// WebAssembly 로 빌드한 GNU 프로그램(sed, patch, coreutils)을 서버 안에서 돌린다.
//
// 프로그램은 Node 의 API 가 없는 새 vm 문맥에서, 메모리 안의 파일만 보고 돈다. 외부 프로세스와
// 서버의 디스크에는 닿을 수 없다. 프로그램은 동기로 돌고 드라이브는 비동기라서, 아직 안 읽은
// 경로를 만나면 멈추고(`Missing`) 그 파일을 읽은 뒤 처음부터 다시 돌린다. 난수와 시계를 고정해
// 다시 돌려도 같은 길을 간다. 끝나면 달라진 파일만 드라이브에 쓴다.

import { readFile } from "node:fs/promises";
import vm from "node:vm";

import { makeDirs, parentOf } from "../commands/mutate.js";
import { Output } from "../shell/io.js";
import type { Invocation } from "../shell/registry.js";
import { isVfsError, VfsError } from "../vfs/errors.js";
import { formatPath, type CfsPath } from "../vfs/path.js";

/** Vercel 의 파일 추적은 `new URL(글자, import.meta.url)` 꼴만 알아본다. 이 꼴이 아니면 배포 묶음에서 빠진다. */
const PROGRAMS = {
  sed: [
    new URL("../../node_modules/@ai-ecoverse/wasm-sed/bin/sed", import.meta.url),
    new URL("../../node_modules/@ai-ecoverse/wasm-sed/bin/sed.wasm", import.meta.url),
  ],
  patch: [
    new URL("../../node_modules/@ai-ecoverse/wasm-patch/bin/patch", import.meta.url),
    new URL("../../node_modules/@ai-ecoverse/wasm-patch/bin/patch.wasm", import.meta.url),
  ],
  coreutils: [
    new URL("../../node_modules/@ai-ecoverse/wasm-coreutils/bin/coreutils", import.meta.url),
    new URL("../../node_modules/@ai-ecoverse/wasm-coreutils/bin/coreutils.wasm", import.meta.url),
  ],
} as const;

export type Program = keyof typeof PROGRAMS;

/** 끝나지 않는 스크립트(`sed ':a;ba'`)를 끊는 시간. */
const TIME_LIMIT_MS = 10_000;
const ENOENT = 44;
const O_EXCL = 0o200;

interface Loaded {
  glue: vm.Script;
  wasm: object;
}

/** `lib` 에 WebAssembly 타입이 없어 쓰는 것만 적는다. */
declare const WebAssembly: {
  compile(bytes: Uint8Array): Promise<object>;
  instantiate(module: object, imports: object): Promise<object>;
};

const loaded = new Map<Program, Promise<Loaded>>();

function load(program: Program): Promise<Loaded> {
  let found = loaded.get(program);
  if (!found) {
    const [glue, wasm] = PROGRAMS[program];
    found = (async () => ({
      glue: new vm.Script(await readFile(glue, "utf8"), { filename: glue.pathname }),
      wasm: await WebAssembly.compile(await readFile(wasm)),
    }))();
    found.catch(() => loaded.delete(program));
    loaded.set(program, found);
  }
  return found;
}

/** 메모리 안의 파일시스템(Emscripten MEMFS)에서 쓰는 것. */
interface MemFs {
  cwd(): string;
  chdir(path: string): void;
  lookupPath(path: string, options?: object): unknown;
  mkdirTree(path: string): void;
  writeFile(path: string, data: Uint8Array): void;
  readFile(path: string): Uint8Array;
  readdir(path: string): string[];
  stat(path: string): { mode: number };
  isDir(mode: number): boolean;
  chmod(path: string, mode: number): void;
  open(path: string, flags: string | number, mode?: number): { stream_ops: object };
  close(stream: unknown): void;
  getStream(fd: number): unknown;
  write(stream: unknown, data: Uint8Array, offset: number, length: number): number;
}

type Node =
  | { kind: "file"; path: CfsPath; data: Uint8Array; readOnly: boolean }
  | { kind: "dir" | "missing"; path: CfsPath };

/** 아직 안 읽은 경로를 만났다. */
class Missing {
  constructor(readonly key: string) {}
}
/** 표준 입력을 읽기 시작했다. */
class NeedStdin {}
/** 스크립트가 명령을 부른다(sed 의 `e`). */
class Command {
  constructor(readonly source: string) {}
}

export interface GnuOptions {
  /** 미리 읽을 경로. 없는 경로가 섞여도 된다. */
  preload?: readonly string[];
  stdin?: Uint8Array;
  timeLimitMs?: number;
}

/** 드라이브 파일은 메모리에서 이 폴더 아래에 둔다. `/mnt/G:/docs/a.md` 가 `G:/docs/a.md` 다. */
const ROOT = "/mnt/";
/** 셸의 현재 위치와 상관없는 경로. */
const ABSOLUTE = /^(\/|cfs:\/\/|[A-Za-z]:|[\p{L}\p{N}_-]{2,}:($|\/))/u;

const keyOf = (path: CfsPath) => ROOT + formatPath(path).replace("://", ":/").replace(/^\/|\/$/g, "");

/** `keyOf` 의 반대. 메모리 파일시스템은 겹친 `/` 를 하나로 줄인다. */
function pathOf(key: string): string {
  const rest = key.slice(ROOT.length);
  return rest.startsWith("cfs:/") ? rest.replace("cfs:/", "cfs://") : ABSOLUTE.test(rest) ? rest : `/${rest}`;
}

/** argv[0] 은 에러 문구에 붙는 이름이다. */
export async function runGnu(call: Invocation, program: Program, argv: readonly string[], options: GnuOptions = {}): Promise<number> {
  const { glue, wasm } = await load(program);
  // 파일을 적은 명령은 실제로 읽을 때만 입력을 비운다. `sed -i ... f; patch` 의 patch 가 받을 입력이다.
  let stdin = options.stdin ?? (options.preload?.length ? undefined : call.stdin.read());
  const nodes = new Map<string, Node>();
  const outputs: { data: Uint8Array; status: number }[] = [];

  const fetch = async (key: string): Promise<void> => {
    if (nodes.has(key) || key.length <= ROOT.length) return;
    const at = { ...call.resolve(pathOf(key)), trailingSlash: false };
    try {
      const stat = await call.fs.stat(at);
      if (stat.kind === "dir") nodes.set(key, { kind: "dir", path: at });
      else nodes.set(key, { kind: "file", path: at, data: await call.fs.read(at), readOnly: stat.readOnly });
    } catch (error) {
      // 폴더로 가는 바로가기.
      if (isVfsError(error, "EISDIR")) nodes.set(key, { kind: "dir", path: at });
      else if (isVfsError(error, "ENOENT") || isVfsError(error, "ENOTDIR")) {
        nodes.set(key, { kind: "missing", path: at });
        // 새 파일을 만들 수 있는지는 폴더가 있는지로 갈린다.
        await fetch(key.slice(0, key.lastIndexOf("/")));
      } else throw error;
    }
  };
  await fetch(keyOf(call.state.cwd));
  const queue = [...new Set(options.preload)].map((path) => keyOf(call.resolve(path)));
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let path = queue.shift(); path !== undefined; path = queue.shift()) await fetch(path);
  }));
  const now = Date.now();

  for (;;) {
    const attempt = await start(call, glue, wasm, argv, stdin, nodes, outputs, now, options.timeLimitMs ?? TIME_LIMIT_MS);
    if (attempt instanceof Missing) await fetch(attempt.key);
    else if (attempt instanceof NeedStdin) stdin = call.stdin.read();
    else if (attempt instanceof Command) {
      const stdout = new Output();
      const status = await call.script(attempt.source, { stdout });
      outputs.push({ data: stdout.bytes(), status });
    } else {
      call.stdout.write(attempt.stdout);
      call.stderr.write(attempt.stderr);
      return (await save(call, attempt.fs, nodes)) ? attempt.status : attempt.status || 1;
    }
  }
}

interface Finished {
  status: number;
  stdout: Uint8Array;
  stderr: Uint8Array;
  fs: MemFs;
}

/** 새 문맥에서 처음부터 한 번 돌린다. */
async function start(
  call: Invocation,
  glue: vm.Script,
  wasm: object,
  argv: readonly string[],
  stdin: Uint8Array | undefined,
  nodes: ReadonlyMap<string, Node>,
  outputs: readonly { data: Uint8Array; status: number }[],
  now: number,
  limit: number,
): Promise<Finished | Missing | NeedStdin | Command> {
  let ready!: () => void;
  let broken!: (error: unknown) => void;
  const started = new Promise<void>((resolve, reject) => {
    ready = resolve;
    broken = reject;
  });
  let commands = 0;
  let stopped: unknown;
  /** 프로그램을 끊는다. 문맥 밖에서 던진 값은 그대로 밖으로 나온다. */
  const stop = (reason: unknown): never => {
    stopped = reason;
    throw reason;
  };
  const context: Record<string, any> = vm.createContext({
    // 웹 워커인 척해서 Node 갈래(`require`)를 타지 않게 한다.
    WorkerGlobalScope: true,
    self: { location: { href: "" } },
    console: { log() {}, error() {}, warn() {} },
    TextDecoder,
    TextEncoder,
    URL,
    crypto: { getRandomValues: (view: Uint8Array) => view.fill(7) },
    performance: { now: () => 0 },
    Module: {
      thisProgram: argv[0],
      preRun: () => {
        Object.assign(context["ENV"], { LANG: "C.UTF-8", LC_ALL: "C.UTF-8", TMPDIR: "/tmp", TZ: "UTC0", HOME: "/tmp" });
      },
      instantiateWasm: (imports: object, done: (instance: object) => void) => {
        WebAssembly.instantiate(wasm, imports).then(done).catch(broken);
      },
      onRuntimeInitialized: () => ready(),
      onAbort: (what: unknown) => broken(new Error(String(what))),
      // 프로세스 표를 흉내 낸다. 셸 명령(`sh -c`)만 cloud-fs 해석기가 받는다.
      sliccKernel: {
        spawn: (file: string, args: string[], _env: unknown, _cwd: unknown, fds: number[], pairs: number[][]) => {
          if (!/(^|\/)sh$/.test(file) || args[1] !== "-c") return -ENOENT;
          const done = outputs[commands++];
          if (!done) return stop(new Command(args.slice(2).filter((a) => a !== "--")[0] ?? ""));
          const target = pairs.find(([, to]) => to === 1)?.[0] ?? (fds[1]! >= 0 ? fds[1]! : 1);
          if (done.data.length > 0) fs().write(fs().getStream(target), done.data, 0, done.data.length);
          return 1000 + commands;
        },
        wait: (pid: number) => {
          const id = pid > 0 ? pid : 1000 + commands;
          return [id, ((outputs[id - 1001]?.status ?? 0) & 0xff) << 8];
        },
      },
    },
  });
  const fs = (): MemFs => context["FS"];
  vm.runInContext(`Date.now = () => ${now}`, context);
  glue.runInContext(context);
  await started;

  const mem = fs();
  mem.mkdirTree(ROOT);
  for (const [key, node] of nodes) if (node.kind === "dir") mem.mkdirTree(key);
  for (const [key, node] of nodes) {
    if (node.kind !== "file") continue;
    mem.mkdirTree(key.slice(0, key.lastIndexOf("/")));
    mem.writeFile(key, node.data);
    if (node.readOnly) mem.chmod(key, 0o444);
  }
  mem.writeFile("/stdin", stdin ?? new Uint8Array());
  for (const fd of [0, 1, 2]) mem.close(mem.getStream(fd));
  // 닫은 순서대로 0, 1, 2 번을 받는다.
  const input = mem.open("/stdin", "r");
  if (!stdin) input.stream_ops = { ...input.stream_ops, read: () => stop(new NeedStdin()) };
  mem.open("/stdout", "a");
  mem.open("/stderr", "a");

  mem.chdir(nodes.has(keyOf(call.state.cwd)) ? keyOf(call.state.cwd) : ROOT);

  // 드라이브 문자와 가상 루트로 적은 경로를 메모리의 자리로 바꾼다.
  const syscalls = context["SYSCALLS"];
  const text = syscalls.getStr as (pointer: number) => string;
  syscalls.getStr = (pointer: number) => {
    const path = text(pointer);
    if (path === "/dev/stdin") return "/stdin";
    if (!ABSOLUTE.test(path) || /^\/(tmp|dev|proc|etc|usr|mnt)(\/|$)/.test(path)) return path;
    try {
      return keyOf(call.resolve(path));
    } catch (error) {
      return stop(error);
    }
  };
  // 폴더 핸들에서 이어지는 상대 경로까지, 모든 경로가 여기서 절대 경로로 만난다.
  const lookup = mem.lookupPath.bind(mem);
  let watching = true;
  const fresh = new Set<string>();
  const absolute = (path: string): string =>
    context["PATH"].normalize(path.startsWith("/") ? path : `${mem.cwd()}/${path}`).replace(/\/$/, "");
  mem.lookupPath = (path, lookupOptions) => {
    if (watching && path) {
      const key = absolute(path);
      if (key.startsWith(ROOT) && !nodes.has(key) && !fresh.has(key)) return stop(new Missing(key));
    }
    return lookup(path, lookupOptions);
  };
  // 새로 만들 때만 여는 파일(`sed -i` 의 임시 파일)은 드라이브에 묻지 않는다. 끝까지 남으면
  // 저장할 때 같은 이름이 있는지 드라이브가 가린다.
  const open = mem.open.bind(mem);
  mem.open = (path, flags, mode) => {
    if (typeof path === "string" && typeof flags === "number" && flags & O_EXCL) fresh.add(absolute(path));
    return open(path, flags, mode);
  };

  context["argv"] = argv.slice(1);
  let status: number;
  try {
    status = vm.runInContext("callMain(Array.from(argv))", context, { timeout: limit });
    // 존재만 떠보는 곳은 던진 값을 삼킨다.
    if (stopped !== undefined) throw stopped;
  } catch (error) {
    if (stopped instanceof Missing || stopped instanceof NeedStdin || stopped instanceof Command) return stopped;
    if (stopped !== undefined) throw stopped;
    if ((error as { code?: string }).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
      throw new Error(`stopped after ${limit / 1000} seconds; no files were changed`);
    }
    throw error;
  }
  watching = false;
  return { status, stdout: contents(mem, "/stdout"), stderr: contents(mem, "/stderr"), fs: mem };
}

/** 문맥 안의 배열은 바깥의 `Uint8Array` 가 아니라서 옮겨 담는다. */
const contents = (mem: MemFs, path: string) => new Uint8Array(mem.readFile(path));

function exists(mem: MemFs, path: string): boolean {
  try {
    mem.stat(path);
    return true;
  } catch {
    return false;
  }
}

function* files(mem: MemFs, dir: string): Generator<string> {
  for (const name of mem.readdir(dir)) {
    if (name === "." || name === "..") continue;
    const path = `${dir.replace(/\/$/, "")}/${name}`;
    if (mem.isDir(mem.stat(path).mode)) yield* files(mem, path);
    else yield path;
  }
}

/**
 * 달라진 파일만 드라이브에 쓴다. 읽은 판을 `ShellFs` 가 기억하므로 그사이 바뀐 파일은 덮지 않는다.
 * 새 파일(백업)을 먼저, 지우기를 마지막에 한다.
 */
async function save(call: Invocation, mem: MemFs, nodes: ReadonlyMap<string, Node>): Promise<boolean> {
  const left = new Set(files(mem, ROOT));
  const changes: { path: CfsPath; run: () => Promise<unknown>; order: number }[] = [];
  const removed = [...nodes].flatMap(([key, node]) => (node.kind === "file" && !left.has(key) ? [node] : []));
  for (const key of left) {
    const node = nodes.get(key) ?? { kind: "missing" as const, path: call.resolve(pathOf(key)) };
    const data = contents(mem, key);
    const { path } = node;
    if (node.kind === "missing") {
      // 내용이 같은 채 사라진 파일은 이름이 바뀐 것이다(git 형식의 patch).
      const from = removed.findIndex((r) => data.length > 0 && call.fs.sameMount(r.path, path) && Buffer.compare(r.data, data) === 0);
      const old = from < 0 ? undefined : removed.splice(from, 1)[0];
      const write = async () => {
        const parent = nodes.get(key.slice(0, key.lastIndexOf("/")));
        if (parent?.kind !== "dir") await makeDirs(call, parentOf(path));
        if (old) await call.fs.rename(old.path, path, false);
        else await call.fs.create(path, data, true);
      };
      changes.push({ path, order: 0, run: write });
    } else if (node.kind === "file" && Buffer.compare(data, node.data) !== 0) {
      changes.push({ path, order: 1, run: () => call.fs.write(path, data) });
    }
  }
  for (const { path } of removed) changes.push({ path, order: 2, run: () => call.fs.unlink(path) });
  // patch 는 파일을 지워 빈 폴더도 지운다. 메모리에는 읽은 것만 있으니 정말 비었는지는 드라이브가 가린다.
  for (const [key, node] of nodes) {
    if (node.kind !== "dir" || exists(mem, key)) continue;
    const run = async () => {
      try {
        await call.fs.rmdir(node.path);
      } catch (error) {
        if (!isVfsError(error, "ENOTEMPTY")) throw error;
      }
    };
    changes.push({ path: node.path, order: 3 + 1 / node.path.segments.length, run });
  }
  let complete = true;
  for (const { path, run } of changes.sort((a, b) => a.order - b.order)) {
    try {
      await run();
    } catch (error) {
      call.report(error instanceof VfsError ? error : new VfsError("EIO", formatPath(path), { cause: error }), formatPath(path));
      complete = false;
    }
  }
  return complete;
}
