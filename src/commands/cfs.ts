// cloud-fs 확장(`명령어-목록` 12절)과 기본 연산(`인터페이스.md` 세 층)을 `cfs <하위명령>` 으로 낸다.
// 세 방언이 같은 꼴을 받는다. 옵션은 `--name 값` 이나 `--name=값` 이다. 기본 연산의 결과는 JSON 이다.

import { UsageError, type CommandRegistry, type Invocation } from "../shell/registry.js";
import { PERSONAL_WORKSPACE } from "../store/teams.js";
import { isVfsError, VfsError } from "../vfs/errors.js";
import { nfc } from "../vfs/names.js";
import type { FileSystemOps, TrashEntry } from "../vfs/ops.js";
import { formatPath, mountPath, normalizeDrive, resolvePath, VIRTUAL_ROOT, type CfsPath } from "../vfs/path.js";
import { teamOf } from "../mounts/context.js";
import { byName, child, encoder, entryJson, writeJson } from "./common.js";
import { requireControl, workspaceOf } from "./control.js";

interface Args {
  positional: string[];
  options: Map<string, string>;
  json: boolean;
}

/** 하위명령마다 받는 옵션. true 면 값을 받는다. */
function parse(argv: readonly string[], accepted: Record<string, boolean>): Args {
  const out: Args = { positional: [], options: new Map(), json: false };
  let ended = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!ended && arg === "--") {
      ended = true;
    } else if (!ended && (arg === "--json" || arg.toLowerCase() === "/json")) {
      out.json = true;
    } else if (!ended && arg.startsWith("--")) {
      const at = arg.indexOf("=");
      const name = arg.slice(2, at < 0 ? undefined : at);
      if (!Object.hasOwn(accepted, name)) throw new UsageError(`unrecognized option '--${name}'`);
      if (!accepted[name]) {
        if (at >= 0) throw new UsageError(`option '--${name}' doesn't allow an argument`);
        out.options.set(name, "");
        continue;
      }
      const value = at < 0 ? argv[++i] : arg.slice(at + 1);
      if (value === undefined) throw new UsageError(`option requires an argument: --${name}`);
      out.options.set(name, value);
    } else {
      out.positional.push(arg);
    }
  }
  return out;
}

function operands(args: Args, min: number, max: number, usage: string): string[] {
  if (args.positional.length < min || args.positional.length > max) throw new UsageError(`usage: cfs ${usage}`);
  return args.positional;
}

function whole(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw new UsageError(`invalid ${name}: '${value}'`);
  return Number(value);
}

/** 서비스마다 없을 수 있는 연산을 꺼낸다. */
function op<K extends keyof FileSystemOps>(ops: FileSystemOps, name: K, inner: string): NonNullable<FileSystemOps[K]> {
  const found = ops[name];
  if (!found) throw new VfsError("ENOTSUP", inner, { detail: `this drive does not support ${name}` });
  return (found as Function).bind(ops) as NonNullable<FileSystemOps[K]>;
}

/** 드라이브를 가리키는 인자. 가상 루트면 마운트 전부다. */
async function mountsAt(call: Invocation, arg: string | undefined): Promise<CfsPath[]> {
  const path = arg === undefined ? call.state.cwd : call.resolve(arg);
  if (path.drive !== null) return [path];
  const drives = await call.fs.readdir(path);
  return drives.map((d) => ({ ...path, drive: normalizeDrive(d.name), segments: [] }));
}

const rootOf = (path: CfsPath): CfsPath => ({ ...path, segments: [], trailingSlash: false });
/** 마운트 안 경로를 그 드라이브의 경로로 되돌린다. */
const inDrive = (base: CfsPath, inner: string): CfsPath => ({
  ...rootOf(base),
  segments: inner.split("/").filter((s) => s !== ""),
});

/** 여러 드라이브를 훑을 때 하나가 안 되면 알리고 이어간다. 하나만 물었으면 그대로 실패다. */
async function eachDrive(call: Invocation, paths: CfsPath[], work: (path: CfsPath) => Promise<void>): Promise<number> {
  let status = 0;
  for (const path of paths) {
    try {
      await work(path);
    } catch (error) {
      if (paths.length === 1) throw error;
      call.report(error, formatPath(rootOf(path), call.dialect));
      status = 1;
    }
  }
  return status;
}

// 워크스페이스와 팀

async function ws(call: Invocation, argv: string[]): Promise<number> {
  const [verb = "ls", ...rest] = argv;
  const control = requireControl(call);
  const args = parse(rest, {});
  if (verb === "ls") {
    operands(args, 0, 0, "ws ls");
    const current = workspaceOf(call);
    const list = (await control.workspaces()).map((w) => ({ ...w, current: teamOf(w.name) === teamOf(current) }));
    if (args.json) writeJson(call, list);
    else for (const w of list) call.stdout.write(`${w.current ? "*" : " "} ${w.name}${w.role ? `  (${w.role})` : ""}\n`);
    return 0;
  }
  if (verb !== "use") throw new UsageError("usage: cfs ws ls|use <name>");
  const [name] = operands(args, 1, 1, "ws use <name>");
  const next = teamOf(name) ?? PERSONAL_WORKSPACE;
  // 팀원이 아니면 여기서 EACCES 다.
  const home = await control.home(next);
  if (next !== workspaceOf(call)) {
    // 같은 문자도 워크스페이스마다 다른 드라이브라서 위치를 이어 쓰지 않는다.
    call.state.workspace = next;
    call.state.home = home;
    call.state.cwd = VIRTUAL_ROOT;
    call.state.dirStack.length = 0;
    call.state.driveCwd.clear();
    call.state.vars.delete("OLDPWD");
  }
  if (args.json) writeJson(call, { workspace: next });
  else call.stdout.write(`workspace: ${next}\n`);
  return 0;
}

const TEAM_USAGE = "usage: cfs team ls [team] | create <team> | add|remove|promote <team> <email>";

async function team(call: Invocation, argv: string[]): Promise<number> {
  const [verb = "ls", ...rest] = argv;
  const control = requireControl(call);
  const args = parse(rest, {});
  const [name, email] = args.positional;
  if (verb === "ls" && args.positional.length <= 1) {
    if (name === undefined) {
      const teams = (await control.workspaces()).filter((w) => w.role);
      if (args.json) writeJson(call, teams);
      else for (const t of teams) call.stdout.write(`${t.name}  (${t.role})\n`);
    } else {
      const members = await control.team.members(name);
      if (args.json) writeJson(call, members);
      else for (const m of members) call.stdout.write(`${m.email}  (${m.role})\n`);
    }
    return 0;
  }
  if (verb === "create" && args.positional.length === 1) {
    await control.team.create(name!);
    call.stdout.write(`team ${name} created\n`);
    return 0;
  }
  const change = verb === "add" ? "add" : verb === "remove" || verb === "rm" ? "remove" : verb === "promote" ? "promote" : undefined;
  if (!change || args.positional.length !== 2) throw new UsageError(TEAM_USAGE);
  await control.team[change](name!, email!);
  const done = { add: "added to", remove: "removed from", promote: "is now an admin of" }[change];
  call.stdout.write(`${email} ${done} ${name}\n`);
  return 0;
}

// 휴지통

const trashLine = (entry: TrashEntry, where: string) =>
  `${entry.id}  ${entry.trashedAt?.slice(0, 16).replace("T", " ") ?? "-"}  ${where}`;

async function trashList(call: Invocation, argv: string[]): Promise<number> {
  const args = parse(argv, {});
  const [where] = operands(args, 0, 1, "trash ls [drive]");
  const rows: (TrashEntry & { drive: string })[] = [];
  const status = await eachDrive(call, await mountsAt(call, where), async (path) => {
    const entries = await call.fs.at(rootOf(path), (ops, inner) => op(ops, "trash_list", inner)());
    for (const entry of entries) {
      const originalPath = entry.originalPath === undefined ? undefined : formatPath(inDrive(path, entry.originalPath));
      rows.push({ ...entry, originalPath, drive: `${path.drive}:` });
    }
  });
  rows.sort((a, b) => (b.trashedAt ?? "").localeCompare(a.trashedAt ?? ""));
  if (args.json) writeJson(call, rows);
  else {
    for (const row of rows) {
      call.stdout.write(`${trashLine(row, row.originalPath ?? `${row.drive} ${row.name}`)}\n`);
    }
  }
  return status;
}

/** 휴지통 id 나 지우기 전 경로를 받는다. 같은 경로를 여러 번 지웠으면 가장 늦게 지운 것이다.
 * 구글 내 드라이브처럼 지운 시각을 주지 않는 곳에서는 고를 근거가 없으므로, 복원하지 않고 후보 id 를 보여 준다. */
async function restore(call: Invocation, argv: string[]): Promise<number> {
  const args = parse(argv, { drive: true });
  const [what] = operands(args, 1, 1, "restore <id|path> [--drive G:]");
  const pathLike = /[/\\:]/.test(what!);
  const wanted = pathLike ? call.resolve(what!) : undefined;
  const where = args.options.get("drive");
  const candidates = where !== undefined ? await mountsAt(call, where) : wanted ? [wanted] : await mountsAt(call, undefined);
  const byName = wanted ?? call.resolve(what!);

  const found: { path: CfsPath; entry: TrashEntry }[] = [];
  const named: { path: CfsPath; entry: TrashEntry }[] = [];
  const status = await eachDrive(call, candidates, async (path) => {
    for (const entry of await call.fs.at(rootOf(path), (ops, inner) => op(ops, "trash_list", inner)())) {
      if (!pathLike && entry.id === what) found.push({ path, entry });
      else if (entry.originalPath !== undefined && byName.drive === path.drive && nfc(entry.originalPath) === mountPath(byName)) {
        named.push({ path, entry });
      }
    }
  });
  if (found.length === 0) {
    named.sort((a, b) => (b.entry.trashedAt ?? "").localeCompare(a.entry.trashedAt ?? ""));
    const [first, second] = named;
    if (second && (named.some(({ entry }) => !entry.trashedAt) || first!.entry.trashedAt === second.entry.trashedAt)) {
      call.stderr.write(`cfs: ${named.length} items were deleted from this path and which is the latest is unknown; nothing restored. Pass one of these ids to cfs restore:\n`);
      for (const { entry } of named) call.stderr.write(`${trashLine(entry, what!)}\n`);
      return 1;
    }
    if (named.length > 1) call.stderr.write(`cfs: ${named.length} items were deleted from this path; restoring the latest\n`);
    found.push(...named.slice(0, 1));
  }
  const match = found[0];
  if (!match && (pathLike || candidates.length !== 1)) {
    if (status !== 0) return status;
    throw new VfsError("ENOENT", what!, { detail: "not in the trash" });
  }
  // 목록에 없는 id 는 어댑터가 판단한다.
  const path = match?.path ?? candidates[0]!;
  const id = match?.entry.id ?? what!;
  const stat = await call.fs.at(rootOf(path), (ops, inner) => op(ops, "restore", inner)(id));
  const original = match?.entry.originalPath;
  const restored = original === undefined ? undefined : formatPath(inDrive(path, original));
  const remaining = stat.remaining?.map((e) => ({ ...e, originalPath: formatPath(inDrive(path, e.originalPath!)) }));
  if (args.json) writeJson(call, { ...stat, ...(restored === undefined ? {} : { path: restored }), ...(remaining ? { remaining } : {}) });
  else call.stdout.write(`restored ${restored ?? stat.name}\n`);
  if (remaining?.length) {
    call.stderr.write("cfs: these items were deleted with the folder and were not restored. Pass each id to cfs restore, folders first:\n");
    for (const entry of remaining) call.stderr.write(`${trashLine(entry, entry.originalPath)}: ${entry.reason}\n`);
  }
  if (stat.hiddenRemaining) {
    call.stderr.write(`cfs: some hidden items deleted with the folder were not restored; to see them, run in the posix shell: mount -o remount,show_private ${path.drive}:, then cfs trash ls ${path.drive}:\n`);
  }
  return remaining?.length || stat.hiddenRemaining ? 1 : 0;
}

// 검색, 추출, 내보내기, 링크

async function search(call: Invocation, argv: string[]): Promise<number> {
  const args = parse(argv, {});
  const [text, where] = operands(args, 1, 2, "search <text> [path]");
  const hits: Record<string, unknown>[] = [];
  const status = await eachDrive(call, await mountsAt(call, where), async (path) => {
    const found = await call.fs.at(path, (ops, inner) => op(ops, "search", inner)(inner, text!));
    for (const hit of found) hits.push(entryJson(inDrive(path, hit.path), hit.stat));
  });
  if (args.json) writeJson(call, hits);
  else for (const hit of hits) call.stdout.write(`${String(hit.path)}\n`);
  // grep 처럼 찾은 것이 없으면 1 이다.
  return status !== 0 ? status : hits.length > 0 ? 0 : 1;
}

async function text(call: Invocation, argv: string[]): Promise<number> {
  const args = parse(argv, {});
  const [file] = operands(args, 1, 1, "text <path>");
  const result = await call.fs.at(call.resolve(file!), (ops, inner) => op(ops, "text", inner)(inner));
  if (args.json) writeJson(call, result);
  else {
    call.stdout.write(result.text.endsWith("\n") || result.text === "" ? result.text : `${result.text}\n`);
    if (result.note) call.stderr.write(`cfs: ${result.note}\n`);
  }
  return 0;
}

async function exportFile(call: Invocation, argv: string[]): Promise<number> {
  const args = parse(argv, { format: true });
  const [file, positional] = operands(args, 1, 2, "export <path> <md|docx|pdf|csv>");
  const format = args.options.get("format") ?? positional;
  if (format === undefined) throw new UsageError("usage: cfs export <path> <md|docx|pdf|csv>");
  call.stdout.write(await call.fs.at(call.resolve(file!), (ops, inner) => op(ops, "export", inner)(inner, format)));
  return 0;
}

async function url(call: Invocation, argv: string[]): Promise<number> {
  const args = parse(argv, {});
  const files = operands(args, 1, Infinity, "url <path>...");
  const found: { path: string; url: string }[] = [];
  let status = 0;
  for (const file of files) {
    try {
      const path = call.resolve(file);
      found.push({ path: formatPath(path), url: await call.fs.at(path, (ops, inner) => op(ops, "url", inner)(inner)) });
    } catch (error) {
      call.report(error, file);
      status = 1;
    }
  }
  if (args.json) writeJson(call, found);
  else for (const { url } of found) call.stdout.write(`${url}\n`);
  return status;
}

async function uploadUrl(call: Invocation, argv: string[]): Promise<number> {
  const args = parse(argv, { size: true });
  const [file] = operands(args, 1, 1, "upload-url <path> [--size bytes]");
  const size = whole(args.options.get("size"), "size");
  const target = await call.fs.at(call.resolve(file!), (ops, inner) => op(ops, "upload_url", inner)(inner, size));
  if (args.json) writeJson(call, target);
  else {
    const headers = { "content-type": target.contentType, ...target.headers };
    call.stdout.write(`${target.method} ${target.url}\n`);
    for (const [name, value] of Object.entries(headers)) call.stdout.write(`${name}: ${value}\n`);
    if (target.note) call.stderr.write(`cfs: ${target.note}\n`);
  }
  return 0;
}

// 기본 연산

/** `--data` 가 없으면 표준 입력이다. 둘 다 없으면 undefined. */
function content(call: Invocation, args: Args): Uint8Array | undefined {
  const data = args.options.get("data");
  if (data !== undefined) return encoder.encode(data);
  return call.stdin.given ? call.stdin.read() : undefined;
}

type Operation = (call: Invocation, argv: string[]) => Promise<number>;

/** 경로 하나를 받는 연산. */
function onPath(usage: string, work: (call: Invocation, path: CfsPath, args: Args) => Promise<unknown>, options: Record<string, boolean> = {}): Operation {
  return async (call, argv) => {
    const args = parse(argv, options);
    const [file] = operands(args, 1, 1, usage);
    writeJson(call, await work(call, call.resolve(file!), args));
    return 0;
  };
}

/** 경로 둘을 받는 연산. */
function onPair(usage: string, work: (call: Invocation, from: CfsPath, to: CfsPath, args: Args) => Promise<unknown>, options: Record<string, boolean> = {}): Operation {
  return async (call, argv) => {
    const args = parse(argv, options);
    const [from, to] = operands(args, 2, 2, usage);
    writeJson(call, await work(call, call.resolve(from!), call.resolve(to!), args));
    return 0;
  };
}

const OPERATIONS: Record<string, Operation> = {
  stat: onPath("stat <path>", async (call, path) => entryJson(path, await call.fs.stat(path))),
  readdir: onPath("readdir <path>", async (call, path) =>
    (await call.fs.readdir(path)).map((s) => entryJson(child(path, s.name), s)),
  ),
  read: async (call, argv) => {
    const args = parse(argv, { offset: true, length: true });
    const [file] = operands(args, 1, 1, "read <path> [--offset n] [--length n]");
    const offset = whole(args.options.get("offset"), "offset");
    const length = whole(args.options.get("length"), "length");
    call.stdout.write(await call.fs.read(call.resolve(file!), offset, length));
    return 0;
  },
  write: onPath(
    "write <path> [--if-version v] [--data text]",
    async (call, path, args) => {
      const data = content(call, args);
      // 입력 없이 부른 것을 빈 파일 쓰기로 받으면 내용이 지워진다.
      if (!data) throw new UsageError("nothing to write; give the content on stdin or with --data");
      const result = await call.fs.write(path, data, args.options.get("if-version"));
      const written = result.conflict ? resolvePath(result.conflict.copyPath) : path;
      return { ...entryJson(written, result.stat), ...(result.conflict ? { conflict: result.conflict } : {}) };
    },
    { "if-version": true, data: true },
  ),
  create: onPath(
    "create <path> [--exclusive] [--data text]",
    async (call, path, args) => entryJson(path, await call.fs.create(path, content(call, args), args.options.has("exclusive"))),
    { exclusive: false, data: true },
  ),
  mkdir: onPath("mkdir <path>", async (call, path) => entryJson(path, await call.fs.mkdir(path))),
  rename: onPair(
    "rename <from> <to> [--replace]",
    async (call, from, to, args) => {
      await call.fs.rename(from, to, args.options.has("replace"));
      return { from: formatPath(from), to: formatPath(to) };
    },
    { replace: false },
  ),
  unlink: onPath("unlink <path>", async (call, path) => {
    await call.fs.unlink(path);
    return { path: formatPath(path), trashed: true };
  }),
  rmdir: onPath("rmdir <path>", async (call, path) => {
    await call.fs.rmdir(path);
    return { path: formatPath(path), trashed: true };
  }),
  copy: onPair("copy <from> <to>", async (call, from, to) => {
    if (!(await call.fs.copy(from, to))) {
      throw new VfsError(call.fs.sameMount(from, to) ? "ENOTSUP" : "EXDEV", formatPath(to), {
        detail: "no server-side copy here; use cp",
      });
    }
    return { from: formatPath(from), to: formatPath(to) };
  }),
  symlink: onPair("symlink <target> <path>", async (call, target, path) => {
    if (!call.fs.sameMount(target, path)) throw new VfsError("EXDEV", formatPath(path));
    return entryJson(path, await call.fs.at(path, (ops, inner) => op(ops, "symlink", inner)(mountPath(target), inner)));
  }),
  readlink: onPath("readlink <path>", async (call, path) => {
    const target = await call.fs.at(path, (ops, inner) => op(ops, "readlink", inner)(inner));
    return { path: formatPath(path), target: formatPath(inDrive(path, target)) };
  }),
  utimens: async (call, argv) => {
    const args = parse(argv, {});
    const [file, time] = operands(args, 2, 2, "utimens <path> <ISO 8601 time>");
    if (Number.isNaN(Date.parse(time!))) throw new UsageError(`invalid date format '${time}'`);
    const path = call.resolve(file!);
    await call.fs.utimens(path, new Date(time!).toISOString());
    writeJson(call, entryJson(path, await call.fs.stat(path)));
    return 0;
  },
  versions: onPath("versions <path>", (call, path) => call.fs.at(path, (ops, inner) => op(ops, "versions", inner)(inner))),
  changes: async (call, argv) => {
    const args = parse(argv, { cursor: true });
    const [where] = operands(args, 0, 1, "changes [drive] [--cursor c]");
    const path = call.resolve(where ?? ".");
    writeJson(call, await call.fs.at(rootOf(path), (ops, inner) => op(ops, "changes", inner)(args.options.get("cursor"))));
    return 0;
  },
  quota: async (call, argv) => {
    const args = parse(argv, {});
    const [where] = operands(args, 0, 1, "quota [drive]");
    const path = call.resolve(where ?? ".");
    writeJson(call, await call.fs.at(rootOf(path), (ops, inner) => op(ops, "quota", inner)()));
    return 0;
  },
};

// `_context-protocol` 읽기 통로

async function ontology(call: Invocation, argv: string[]): Promise<number> {
  const args = parse(argv, {});
  const [where] = operands(args, 0, 1, "ontology [path]");
  if (where === undefined) {
    // 지금 워크스페이스에서 온톨로지가 있는 드라이브를 알려 준다.
    const found: string[] = [];
    const status = await eachDrive(call, await mountsAt(call, "/"), async (path) => {
      try {
        found.push(formatPath((await call.fs.ontology(path)).path));
      } catch (error) {
        if (!isVfsError(error, "ENOENT")) throw error;
      }
    });
    if (args.json) writeJson(call, found);
    else for (const path of found) call.stdout.write(`${path}\n`);
    return status !== 0 ? status : found.length > 0 ? 0 : 1;
  }
  const entry = await call.fs.ontology(call.resolve(where));
  if (entry.data) {
    call.stdout.write(entry.data);
    return 0;
  }
  const entries = [...entry.entries!].sort((a, b) => byName(a.name, b.name));
  if (args.json) writeJson(call, entries.map((s) => entryJson(child(entry.path, s.name), s)));
  else for (const s of entries) call.stdout.write(`${s.name}${s.kind === "dir" ? "/" : ""}\n`);
  return 0;
}

const EXTENSIONS: Record<string, Operation> = {
  ontology,
  ws,
  team,
  trash: (call, argv) => {
    if (argv[0] !== "ls") throw new UsageError("usage: cfs trash ls [drive]");
    return trashList(call, argv.slice(1));
  },
  trash_list: (call, argv) => trashList(call, ["--json", ...argv]),
  restore,
  search,
  text,
  export: exportFile,
  url,
  "upload-url": uploadUrl,
  upload_url: uploadUrl,
};

async function cfs(call: Invocation): Promise<number> {
  const [name, ...rest] = call.args;
  const all = { ...EXTENSIONS, ...OPERATIONS };
  const list = `usage: cfs <command>\n  ${Object.keys(all).join(" ")}\n`;
  if (name === undefined) throw new UsageError(list.trimEnd());
  if (name === "help" || name === "--help") {
    call.stdout.write(list);
    return 0;
  }
  if (!Object.hasOwn(all, name)) throw new UsageError(`'${name}' is not a cfs command`);
  return all[name]!(call, rest);
}

export function registerCfs(registry: CommandRegistry): void {
  registry.register({ names: { posix: ["cfs"], cmd: ["cfs"], powershell: ["cfs"] }, raw: true, run: cfs });
}
