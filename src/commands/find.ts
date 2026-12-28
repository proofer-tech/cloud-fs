// 찾기: find, locate, whereis, where, forfiles.
//
// posix `find` 는 just-bash(Apache-2.0)의 구현을 쓴다. 파일 접근은 ShellFs 에 물린 가상
// 파일시스템으로 하고, `-exec` 의 뒤 명령은 cloud-fs 해석기가 돌린다. 외부 프로세스는 없다.

import { randomUUID } from "node:crypto";
import type { IFileSystem } from "just-bash";

import { Output } from "../shell/io.js";
import { UsageError, type CommandRegistry, type Invocation } from "../shell/registry.js";
import { isVfsError, VfsError } from "../vfs/errors.js";
import type { Stat } from "../vfs/ops.js";
import { formatPath, type CfsPath } from "../vfs/path.js";
import {
  canonical,
  entryJson,
  list,
  nameMatcher,
  takeJson,
  tryStat,
  walk,
  writeJson,
  type WalkEntry,
} from "./common.js";

/** 한 번의 find 가 `-exec` 로 부를 수 있는 명령 수. */
const MAX_EXEC = 100_000;

/** just-bash 가 쓰는 파일시스템. 삭제(`-delete`)는 휴지통으로 간다. */
function bridge(call: Invocation, failures: Map<string, unknown>, follow: ReadonlySet<string>): IFileSystem {
  const resolve = (path: string) => call.resolve(path);
  /** 없다는 것 말고의 실패는 기억해 두었다가 알린다. find 가 삼켜도 결과에 남는다. */
  const guard = async <T>(path: string, run: (at: CfsPath) => Promise<T>): Promise<T> => {
    try {
      return await run(resolve(path));
    } catch (error) {
      if (!isVfsError(error, "ENOENT") && !isVfsError(error, "ENOTDIR")) failures.set(path, error);
      // just-bash 는 메시지 앞의 코드 이름으로 문구를 고른다.
      throw error;
    }
  };
  const info = (stat: Stat) => ({
    isFile: stat.kind === "file" || stat.kind === "native",
    isDirectory: stat.kind === "dir",
    isSymbolicLink: stat.kind === "symlink",
    mode: stat.kind === "dir" ? (stat.readOnly ? 0o555 : 0o755) : stat.readOnly ? 0o444 : 0o644,
    size: stat.size,
    mtime: new Date(stat.mtime),
    identity: stat.id,
  });
  const entries = (path: string) =>
    guard(path, async (at) =>
      (await list(call, at)).map((e) => ({
        name: e.name,
        isFile: e.stat.kind === "file" || e.stat.kind === "native",
        isDirectory: e.stat.kind === "dir",
        isSymbolicLink: e.stat.kind === "symlink",
      })),
    );
  // 끝에 `/` 를 적은 바로가기는 lstat 도 대상을 본다(POSIX).
  const lstat = (path: string) =>
    guard(path, async (at) => info(follow.has(formatPath(at)) ? (await canonical(call, at)).stat : await call.fs.stat(at)));
  const stat = (path: string) => guard(path, async (at) => info((await canonical(call, at)).stat));
  const read = (path: string) => guard(path, (at) => call.fs.read(at));
  const unsupported = (path: string) => Promise.reject(new VfsError("ENOTSUP", path));
  const bytes = (content: string | Uint8Array) => (typeof content === "string" ? new TextEncoder().encode(content) : content);

  return {
    lstat,
    stat,
    exists: async (path) => (await tryStat(call, resolve(path))) !== undefined,
    readdir: async (path) => (await entries(path)).map((e) => e.name),
    readdirWithFileTypes: entries,
    readFile: async (path) => new TextDecoder().decode(await read(path)),
    readFileBuffer: read,
    writeFile: (path, content) => guard(path, async (at) => void (await call.fs.write(at, bytes(content)))),
    appendFile: (path, content) => guard(path, async (at) => void (await call.fs.append(at, bytes(content)))),
    rm: (path) =>
      guard(path, async (at) => {
        if ((await call.fs.stat(at)).kind === "dir") await call.fs.rmdir(at);
        else await call.fs.unlink(at);
      }),
    resolvePath: (base, path) => (/^([^/]+:|\/)/.test(path) ? path : `${base.replace(/\/$/, "")}/${path}`),
    getAllPaths: () => [],
    readlink: (path) =>
      guard(path, (at) =>
        call.fs.at(at, async (ops, inner) => `/${at.drive}${await ops.readlink!(inner)}`),
      ),
    realpath: async (path) => path,
    mkdir: unsupported,
    cp: unsupported,
    mv: unsupported,
    chmod: unsupported,
    symlink: unsupported,
    link: unsupported,
    utimes: unsupported,
  };
}

async function find(call: Invocation): Promise<number> {
  const argv = call.args.filter((a) => a !== "--json");
  const json = argv.length !== call.args.length;
  if (json) {
    if (argv.some((a) => /^-(exec|execdir|ok|printf|print0|delete)$/.test(a))) {
      throw new UsageError("--json cannot be combined with actions");
    }
    // 조건 전체를 묶어야 `-o` 뒤에도 `-print0` 이 걸린다.
    let at = 0;
    while (at < argv.length && !/^[-!(]/.test(argv[at]!)) at++;
    const expression = argv.splice(at);
    argv.push(...(expression.length > 0 ? ["(", ...expression, ")"] : []), "-print0");
  }

  // just-bash 는 시작 경로의 끝 `/` 를 떼고 묻는다.
  const follow = new Set<string>();
  for (const start of argv) {
    if (/^[-!(]/.test(start)) break;
    if (start.length > 1 && start.endsWith("/")) follow.add(formatPath(call.resolve(start)));
  }

  const { Bash, defineCommand } = await import("just-bash");
  const failures = new Map<string, unknown>();
  // find 의 글자 출력 사이에 `-exec` 명령의 바이트를 끼워 넣을 자리표.
  const mark = randomUUID();
  const outputs: Uint8Array[] = [];
  const commands = call.names().filter((name) => name !== "find");
  const shell = new Bash({
    fs: bridge(call, failures, follow),
    cwd: call.state.cwd.drive === null ? "/" : `/${[call.state.cwd.drive, ...call.state.cwd.segments].join("/")}`,
    commands: ["find"],
    defenseInDepth: false,
    executionLimits: { maxCommandCount: MAX_EXEC },
    customCommands: commands.map((name) =>
      defineCommand(name, async (args) => {
        const stdout = new Output();
        const exitCode = await call.run([name, ...args], { stdout });
        const data = stdout.bytes();
        if (data.length === 0) return { stdout: "", stderr: "", exitCode };
        outputs.push(data);
        return { stdout: `\0${mark}:${outputs.length - 1}\0`, stderr: "", exitCode };
      }),
    ),
  });
  const result = await shell.exec("find", { args: argv });
  let status = result.exitCode;

  if (json) {
    const found: unknown[] = [];
    for (const name of result.stdout.split("\0").filter(Boolean)) {
      try {
        const path = call.resolve(name);
        found.push(entryJson(path, await call.fs.stat(path)));
      } catch (error) {
        call.report(error, name);
        status = 1;
      }
    }
    writeJson(call, found);
  } else {
    const parts = result.stdout.split(new RegExp(`\0${mark}:(\\d+)\0`));
    for (const [i, part] of parts.entries()) call.stdout.write(i % 2 ? outputs[Number(part)]! : part);
  }
  call.stderr.write(result.stderr.replace(/^bash: /gm, "find: "));
  for (const [path, error] of failures) {
    call.report(error, path);
    status ||= 1;
  }
  return status;
}

/** 드라이브 전부(가상 루트) 아래에서 이름이나 경로가 맞는 것. */
async function locate(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  if (args.length === 0) throw new UsageError("no pattern to search for specified");
  const fold = call.has("ignore") ? (s: string) => s.toLowerCase() : (s: string) => s;
  const matchers = args.map((arg) => {
    if (/[*?[]/.test(arg)) {
      const whole = nameMatcher(arg);
      return (e: WalkEntry) => whole(e.label);
    }
    return (e: WalkEntry) => fold(call.has("basename") ? e.name : e.label).includes(fold(arg));
  });
  const found: unknown[] = [];
  let hits = 0;
  let status = 0;
  const onError = (error: unknown, label: string) => {
    call.report(error, label);
    status = 1;
  };
  const root: CfsPath = { ...call.state.cwd, drive: null, segments: [], trailingSlash: false };
  for (const drive of await call.fs.readdir(root)) {
    const path = call.resolve(`/${drive.name}`);
    for await (const e of walk(call, path, formatPath(path).replace(/\/$/, ""), { onError })) {
      if (!matchers.some((m) => m(e))) continue;
      hits++;
      if (json) found.push(entryJson(e.path, e.stat));
      else if (!call.has("count")) call.stdout.write(`${e.label}\n`);
    }
  }
  if (json) writeJson(call, found);
  else if (call.has("count")) call.stdout.write(`${hits}\n`);
  return status || (hits > 0 ? 0 : 1);
}

/** 실행 파일이 없으므로 지금 드라이브에서 이름(확장자 제외)이 같은 파일을 찾는다. */
async function whereis(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  if (args.length === 0) throw new UsageError("not enough arguments");
  if (call.state.cwd.drive === null) throw new UsageError("change to a drive first");
  const root: CfsPath = { ...call.state.cwd, segments: [] };
  const hits = new Map<string, string[]>(args.map((a) => [a, []]));
  let status = 0;
  const onError = (error: unknown, label: string) => {
    call.report(error, label);
    status = 1;
  };
  for await (const e of walk(call, root, formatPath(root).replace(/\/$/, ""), { onError })) {
    const dot = e.name.lastIndexOf(".");
    const stem = dot > 0 ? e.name.slice(0, dot) : e.name;
    for (const [name, found] of hits) if (e.name === name || stem === name) found.push(e.label);
  }
  if (json) writeJson(call, Object.fromEntries(hits));
  else for (const [name, found] of hits) call.stdout.write(`${[`${name}:`, ...found].join(" ")}\n`);
  return status;
}

/** cmd `where [/r 폴더] 패턴...`. PATH 가 없으므로 `/r` 이 없으면 현재 폴더만 본다. */
async function where(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  if (args.length === 0) throw new UsageError("ERROR: Invalid syntax.");
  const top = call.value("recurse");
  const root = call.resolve(top ?? ".");
  if ((await call.fs.stat(root)).kind !== "dir") throw new VfsError("ENOTDIR", top ?? ".");
  const matchers = args.map((a) => nameMatcher(/[*?.]/.test(a) ? a : `${a}.*`));
  const found: unknown[] = [];
  let hits = 0;
  let status = 0;
  const onError = (error: unknown, label: string) => {
    call.report(error, label);
    status = 1;
  };
  for await (const e of walk(call, root, formatPath(root), { onError, maxDepth: top === undefined ? 1 : undefined })) {
    if (e.stat.kind === "dir" || !matchers.some((m) => m(e.name))) continue;
    hits++;
    if (json) found.push(entryJson(e.path, e.stat));
    else if (!call.has("quiet")) call.stdout.write(`${formatPath(e.path, "cmd")}\n`);
  }
  if (json) writeJson(call, found);
  else if (hits === 0) call.stderr.write("INFO: Could not find files for the given pattern(s).\n");
  return status || (hits > 0 ? 0 : 1);
}

/** `/c` 의 명령줄을 단어로 나눈다. 파이프와 리다이렉트는 받지 않는다. */
function words(command: string): string[] {
  const out: string[] = [];
  for (const [, quoted, bare] of command.matchAll(/"([^"]*)"|([^\s"]+)/g)) {
    if (bare !== undefined && /[|<>&]/.test(bare)) throw new UsageError("ERROR: pipes and redirection are not supported in /c.");
    out.push(quoted ?? bare!);
  }
  return out;
}

async function forfiles(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  if (args.length > 0) throw new UsageError(`ERROR: Invalid argument/option - '${args[0]}'.`);
  const root = call.resolve(call.value("path") ?? ".");
  if ((await call.fs.stat(root)).kind !== "dir") throw new VfsError("ENOTDIR", call.value("path") ?? ".");
  const matches = nameMatcher(call.value("mask") ?? "*");
  const template = words(call.value("command") ?? "cmd /c echo @file");
  if (template[0]?.toLowerCase() === "cmd" && template[1]?.toLowerCase() === "/c") template.splice(0, 2);
  const date = call.value("date");
  let keep = (_: Stat) => true;
  if (date !== undefined) {
    const parsed = /^([+-]?)(?:(\d+)|(\d{1,2})\/(\d{1,2})\/(\d{4}))$/.exec(date);
    if (!parsed) throw new UsageError("ERROR: Invalid date specified.");
    const [, sign, days, month, day, year] = parsed;
    const limit = days !== undefined ? Date.now() - Number(days) * 86_400_000 : Date.UTC(Number(year), Number(month) - 1, Number(day));
    // 부호가 없으면 `+` 다. 날수를 적으면 `-` 는 그보다 최근, `+` 는 그보다 오래된 것이다.
    keep = (stat) => {
      const time = Date.parse(stat.mtime);
      if (days !== undefined) return sign === "-" ? time >= limit : time <= limit;
      return sign === "-" ? time <= limit : time >= limit;
    };
  }

  const found: unknown[] = [];
  let hits = 0;
  let status = 0;
  const onError = (error: unknown, label: string) => {
    call.report(error, label);
    status = 1;
  };
  for await (const e of walk(call, root, formatPath(root), { onError, maxDepth: call.has("recurse") ? undefined : 1 })) {
    if (!matches(e.name) || !keep(e.stat)) continue;
    hits++;
    if (json) {
      found.push(entryJson(e.path, e.stat));
      continue;
    }
    const dot = e.name.lastIndexOf(".");
    const time = new Date(e.stat.mtime).toISOString();
    const values: Record<string, string> = {
      file: `"${e.name}"`,
      fname: `"${dot > 0 ? e.name.slice(0, dot) : e.name}"`,
      ext: `"${dot > 0 ? e.name.slice(dot + 1) : ""}"`,
      path: `"${formatPath(e.path, "cmd")}"`,
      relpath: `".\\${e.path.segments.slice(root.segments.length).join("\\")}"`,
      isdir: e.stat.kind === "dir" ? "TRUE" : "FALSE",
      fsize: String(e.stat.size),
      fdate: time.slice(0, 10),
      ftime: time.slice(11, 19),
    };
    // cmd 의 echo 는 따옴표를 글자 그대로 낸다. 다른 명령은 따옴표가 벗겨진 인자를 받는다.
    const echo = template[0]?.toLowerCase() === "echo";
    const argv = template.map((word) =>
      word.replace(/@(file|fname|ext|path|relpath|isdir|fsize|fdate|ftime)/gi, (_, key: string) =>
        echo ? values[key.toLowerCase()]! : values[key.toLowerCase()]!.replaceAll('"', ""),
      ),
    );
    // forfiles 는 첫 명령의 출력 앞에 빈 줄을 한 번 낸다.
    if (hits === 1 && call.dialect === "cmd") call.stdout.write("\n");
    if ((await call.run(argv)) !== 0) status = 1;
  }
  if (json) writeJson(call, found);
  else if (hits === 0) {
    call.stderr.write("ERROR: Files of given name not found.\n");
    status = 1;
  }
  return status;
}

export function registerFind(registry: CommandRegistry): void {
  registry.register({ names: { posix: ["find"] }, raw: true, run: find });
  registry.register({
    names: { posix: ["locate"] },
    options: [
      { key: "ignore", posix: ["-i", "--ignore-case"] },
      { key: "basename", posix: ["-b", "--basename"] },
      { key: "count", posix: ["-c", "--count"] },
      { key: "json", posix: ["--json"] },
    ],
    run: locate,
  });
  registry.register({ names: { posix: ["whereis"] }, options: [{ key: "json", posix: ["--json"] }], run: whereis });
  registry.register({
    names: { cmd: ["where"] },
    options: [{ key: "recurse", cmd: ["/r"], value: true }, { key: "quiet", cmd: ["/q"] }, { key: "json", cmd: ["/json"] }],
    noGlob: true,
    run: where,
  });
  registry.register({
    names: { cmd: ["forfiles"] },
    options: [
      { key: "path", cmd: ["/p"], value: true },
      { key: "mask", cmd: ["/m"], value: true },
      { key: "recurse", cmd: ["/s"] },
      { key: "command", cmd: ["/c"], value: true },
      { key: "date", cmd: ["/d"], value: true },
      { key: "json", cmd: ["/json"] },
    ],
    noGlob: true,
    run: forfiles,
  });
}
