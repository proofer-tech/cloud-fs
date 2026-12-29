// 명령 구현이 함께 쓰는 것: 입력 모으기, 폴더 훑기, `--json`, 경로 표기.

import { concat } from "../shell/io.js";
import { segmentRegExp } from "../shell/glob.js";
import { getProperty } from "../shell/objects.js";
import { parseOptions, UsageError, type CommandSpec, type Invocation, type OptionSpec } from "../shell/registry.js";
import { isVfsError, VfsError } from "../vfs/errors.js";
import { nfc } from "../vfs/names.js";
import type { Stat } from "../vfs/ops.js";
import { formatPath, type CfsPath } from "../vfs/path.js";

export const encoder = new TextEncoder();
export const decoder = new TextDecoder();

/** 탐색 명령의 `--json`(확장). cmd 는 `/` 옵션만 풀어서 인자로 남는다. */
export const JSON_OPTION: OptionSpec = { key: "json", posix: ["--json"], cmd: ["/json"], powershell: ["--json", "-Json"] };

export function takeJson(call: Invocation): { json: boolean; args: string[] } {
  const args = call.args.filter((a) => a !== "--json");
  return { json: call.has("json") || args.length !== call.args.length, args };
}

export function writeJson(call: Invocation, value: unknown): void {
  call.stdout.write(`${JSON.stringify(value)}\n`);
}

export function entryJson(path: CfsPath, stat: Stat): Record<string, unknown> {
  return { path: formatPath(path), ...stat };
}

export function child(path: CfsPath, name: string): CfsPath {
  return { ...path, segments: [...path.segments, name], trailingSlash: false };
}

export const childLabel = (dir: string, name: string) => (/[/\\]$/.test(dir) ? `${dir}${name}` : `${dir}/${name}`);

export interface Entry {
  /** 같은 이름이 여럿이면 `이름~id8` 이라 그대로 다시 읽을 수 있다. */
  name: string;
  path: CfsPath;
  stat: Stat;
}

export const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export async function list(call: Invocation, path: CfsPath): Promise<Entry[]> {
  const stats = await call.fs.readdir(path);
  const count = new Map<string, number>();
  for (const s of stats) count.set(nfc(s.name), (count.get(nfc(s.name)) ?? 0) + 1);
  const fold = call.dialect === "posix" ? (s: string) => s : (s: string) => s.toLowerCase();
  return stats
    .map((stat) => {
      const name = count.get(nfc(stat.name))! > 1 ? `${stat.name}~${stat.id.slice(0, 8)}` : stat.name;
      return { name, path: child(path, name), stat };
    })
    .sort((a, b) => byName(fold(a.name), fold(b.name)));
}

export interface WalkEntry extends Entry {
  /** 시작 폴더 표기에 이어 붙인 경로. */
  label: string;
  depth: number;
}

export interface WalkOptions {
  maxDepth?: number;
  /** 목록을 미리 받는다. 탐색하면서 바꾸지 않는 명령만 켠다. */
  ahead?: boolean;
  /** false 면 그 항목과 아래를 뺀다. */
  filter?: (entry: Entry) => boolean;
  /** 읽지 못한 폴더. 빈 결과로 감추지 않는다. */
  onError: (error: unknown, label: string) => void;
}

/** 탐색할 때 동시에 받는 폴더 목록의 수. */
const AHEAD = 8;

/**
 * 곧 들어갈 폴더의 목록을 미리 받는다. 돌려주는 순서와 내용은 하나씩 받을 때와 같다.
 * 탐색하는 동안 폴더를 바꾸는 명령에는 쓰지 않는다. 바꾸기 전의 목록을 보게 된다.
 */
export function listing(call: Invocation) {
  const started = new Map<string, Promise<Entry[]>>();
  const waiting = new Map<string, CfsPath>();
  let running = 0;
  const key = (path: CfsPath) => formatPath(path);
  const start = (id: string, path: CfsPath) => {
    waiting.delete(id);
    running++;
    const result = list(call, path);
    started.set(id, result);
    // 실패는 가져갈 때 알린다.
    const done = () => {
      running--;
      fill();
    };
    result.then(done, done);
    return result;
  };
  const fill = () => {
    for (const [id, path] of waiting) {
      if (running >= AHEAD) return;
      start(id, path);
    }
  };
  return {
    ahead(paths: CfsPath[]): void {
      for (const path of paths) waiting.set(key(path), path);
      fill();
    },
    take(path: CfsPath): Promise<Entry[]> {
      const id = key(path);
      const result = started.get(id) ?? start(id, path);
      started.delete(id);
      return result;
    },
    /** 중간에 그만두면 아직 시작하지 않은 것은 받지 않는다. */
    stop(): void {
      waiting.clear();
    },
  };
}

/** 폴더 아래 전부를 앞에서부터 돈다. 바로가기는 따라 들어가지 않는다. */
export async function* walk(
  call: Invocation,
  root: CfsPath,
  label: string,
  options: WalkOptions,
): AsyncGenerator<WalkEntry> {
  const folders = options.ahead ? listing(call) : undefined;
  const maxDepth = options.maxDepth ?? Infinity;
  async function* visit(folder: CfsPath, label: string, depth: number): AsyncGenerator<WalkEntry> {
    let entries: Entry[];
    try {
      entries = await (folders ? folders.take(folder) : list(call, folder));
    } catch (error) {
      options.onError(error, label);
      return;
    }
    if (options.filter) entries = entries.filter(options.filter);
    const enters = (entry: Entry) => entry.stat.kind === "dir" && depth < maxDepth;
    folders?.ahead(entries.filter(enters).map((entry) => entry.path));
    for (const entry of entries) {
      const here = { ...entry, label: childLabel(label, entry.name), depth };
      yield here;
      if (enters(entry)) yield* visit(entry.path, here.label, depth + 1);
    }
  }
  try {
    yield* visit(root, label, 1);
  } finally {
    folders?.stop();
  }
}

/** cmd 와 PowerShell 의 이름 패턴. `*.*` 는 확장자 없는 이름도 맞는다. */
export function nameMatcher(pattern: string): (name: string) => boolean {
  if (pattern === "*" || pattern === "*.*") return () => true;
  // cmd 와 PowerShell 에서 `[` 는 cmd 면 글자, PowerShell 이면 범위다.
  const regexp = segmentRegExp(pattern, true);
  const literal = nfc(pattern).toLowerCase();
  return (name) => (regexp ? regexp.test(nfc(name)) : nfc(name).toLowerCase() === literal);
}

export const hasWildcard = (text: string) => /[*?[]/.test(text);

/** 마지막 마디가 패턴이면 폴더와 나눈다. */
export function splitPattern(arg: string): { dir: string; pattern?: string } {
  const at = Math.max(arg.lastIndexOf("/"), arg.lastIndexOf("\\"), arg.lastIndexOf(":"));
  const last = arg.slice(at + 1);
  if (!hasWildcard(last)) return { dir: arg };
  return { dir: at < 0 ? "." : arg.slice(0, at + 1), pattern: last };
}

/** 인자들을 와일드카드를 푼 경로 표기로 바꾼다. */
export async function operands(call: Invocation, args: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const arg of args) out.push(...(await call.glob(arg)));
  return out;
}

/** PowerShell 의 `-Path`, `-LiteralPath` 와 위치 인자를 모은다. */
export const PATH_OPTIONS: OptionSpec[] = [
  { key: "path", powershell: ["-Path"], value: true },
  { key: "literal", powershell: ["-LiteralPath"], value: true },
];

export async function pathArgs(call: Invocation, positional: readonly string[]): Promise<string[]> {
  return [...(await operands(call, [...call.values("path"), ...positional])), ...call.values("literal")];
}

/** PowerShell 에서 앞 명령이 객체를 넘겼으면 그 경로들이다. */
export function pipedPaths(call: Invocation): string[] | undefined {
  if (call.dialect !== "powershell") return undefined;
  const objects = call.stdin.readObjects();
  if (!objects) return undefined;
  return objects
    .filter((o) => getProperty(o, "PSIsContainer") !== true)
    .map((o) => String(getProperty(o, "FullName") ?? getProperty(o, "Path") ?? ""))
    .filter((p) => p !== "");
}

export interface Source {
  /** 적은 경로. 표준 입력이면 undefined. */
  name?: string;
  data: Uint8Array;
}

/**
 * 인자의 파일을 차례로 읽는다. 인자가 없거나 `-` 면 표준 입력이다. 읽지 못한 파일은 알리고
 * `failed` 를 올린 뒤 이어간다.
 */
export async function sources(call: Invocation, names: readonly string[]): Promise<{ list: Source[]; failed: boolean }> {
  if (names.length === 0) return { list: [{ data: call.stdin.read() }], failed: false };
  const out: Source[] = [];
  let failed = false;
  for (const name of names) {
    if (name === "-" && call.dialect === "posix") {
      out.push({ data: call.stdin.read() });
      continue;
    }
    try {
      out.push({ name, data: await call.fs.read(call.resolve(name)) });
    } catch (error) {
      call.report(error, name);
      failed = true;
    }
  }
  return { list: out, failed };
}

/** 줄바꿈을 붙인 채로 나눈다. 바이트를 바꾸지 않는다. */
export function splitLines(data: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let start = 0;
  for (let at = data.indexOf(10); at >= 0; at = data.indexOf(10, start)) {
    out.push(data.subarray(start, at + 1));
    start = at + 1;
  }
  if (start < data.length) out.push(data.subarray(start));
  return out;
}

export function textLines(data: Uint8Array): string[] {
  return splitLines(data).map((line) => decoder.decode(line).replace(/\r?\n$/, ""));
}

export const joinBytes = concat;

export function count(value: string, what: string): number {
  if (!/^\d+$/.test(value)) throw new UsageError(`invalid ${what}: '${value}'`);
  return Number(value);
}

export function missingOperand(): never {
  throw new UsageError("missing operand");
}

/** 파일이 있는지 본다. 없는 것만 undefined 이고 다른 실패는 던진다. */
export async function tryStat(call: Invocation, path: CfsPath): Promise<Stat | undefined> {
  try {
    return await call.fs.stat(path);
  } catch (error) {
    if (isVfsError(error, "ENOENT") || isVfsError(error, "ENOTDIR")) return undefined;
    throw error;
  }
}

/** 바로가기를 끝까지 따라간 경로와 stat. 중간 마디의 바로가기도 푼다. */
export async function canonical(call: Invocation, path: CfsPath, hops = 0): Promise<{ path: CfsPath; stat: Stat }> {
  let at: CfsPath = { ...path, segments: [] };
  let stat = await call.fs.stat(at);
  for (const [i, segment] of path.segments.entries()) {
    at = child(at, segment);
    stat = await call.fs.stat(at);
    if (stat.kind !== "symlink") continue;
    if (hops >= 8) throw new VfsError("EINVAL", formatPath(path), { detail: "too many levels of links" });
    const target = await call.fs.at(at, (ops, inner) => {
      if (!ops.readlink) throw new VfsError("ENOTSUP", inner);
      return ops.readlink(inner);
    });
    const rest = path.segments.slice(i + 1);
    const next = { ...at, segments: [...target.split("/").filter((s) => s !== ""), ...rest] };
    return canonical(call, next, hops + 1);
  }
  return { path: at, stat };
}

/**
 * `-5`, `--color=auto` 처럼 옵션 표로 못 적는 꼴을 먼저 바꾼 뒤 옵션을 푼다.
 */
export function rewritten(spec: CommandSpec, rewrite: (argv: string[]) => string[]): CommandSpec {
  return {
    ...spec,
    raw: true,
    run: (call) => {
      const parsed = parseOptions(spec, rewrite(call.argv), call.dialect);
      return spec.run({
        ...call,
        args: parsed.args,
        has: (key) => parsed.options.has(key),
        value: (key) => parsed.options.get(key)?.at(-1),
        values: (key) => parsed.options.get(key) ?? [],
      });
    },
  };
}

/** 출력 색은 없으므로 `--color` 는 받고 버린다. */
export const dropColor = (argv: string[]) => argv.filter((a) => !/^--colou?r(=.*)?$/.test(a));
