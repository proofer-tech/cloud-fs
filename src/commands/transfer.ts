// 복사, 이동, 이름 바꾸기: cp, install, mv, rename, copy, xcopy, robocopy, move, ren,
// Copy-Item, Move-Item, Rename-Item. 마운트 사이 이동은 복사한 뒤 원본을 휴지통으로 보낸다.

import { getProperty, statObject } from "../shell/objects.js";
import { UsageError, type CommandRegistry, type Invocation } from "../shell/registry.js";
import { VfsError } from "../vfs/errors.js";
import { nfc } from "../vfs/names.js";
import type { Stat } from "../vfs/ops.js";
import { formatPath, type CfsPath } from "../vfs/path.js";
import {
  canonical,
  child,
  hasWildcard,
  list,
  missingOperand,
  nameMatcher,
  operands,
  PATH_OPTIONS,
  pathArgs,
  splitPattern,
  tryStat,
  walk,
  joinBytes,
  type Entry,
} from "./common.js";
import {
  confirmer,
  copyEntry,
  makeDirs,
  parentOf,
  PS_COMMON,
  refuseConfirm,
  removeTree,
  reporter,
  show,
  within,
  type CopyOptions,
} from "./mutate.js";

/** 폴더이거나 폴더를 가리키는 바로가기면 true. */
async function isDirectory(call: Invocation, path: CfsPath): Promise<boolean> {
  const stat = await tryStat(call, path);
  if (stat?.kind !== "symlink") return stat?.kind === "dir";
  return (await canonical(call, path)).stat.kind === "dir";
}

const samePath = (call: Invocation, a: CfsPath, b: CfsPath) => within(call, a, b) && a.segments.length === b.segments.length;

/**
 * 하나를 옮긴다. 같은 마운트면 이름만 바꾸고, 다르면 전부 복사한 뒤 원본을 휴지통으로 보낸다.
 * 복사가 하나라도 실패하면 원본을 그대로 둔다. 옮겼으면 true.
 */
async function moveEntry(
  call: Invocation,
  from: CfsPath,
  stat: Stat,
  to: CfsPath,
  report: (error: unknown, path?: string) => void,
): Promise<boolean> {
  if (from.drive === null || from.segments.length === 0) {
    throw new VfsError("EPERM", formatPath(from), { detail: "cannot move a drive root" });
  }
  if (to.drive === null) throw new VfsError("EPERM", "/");
  if (stat.kind === "dir" && within(call, to, from) && !samePath(call, to, from)) {
    throw new VfsError("EINVAL", formatPath(to), { detail: "cannot move a directory into itself" });
  }
  if (call.fs.sameMount(from, to)) {
    await call.fs.rename(from, to, true);
    return true;
  }
  const target = await tryStat(call, to);
  if (target) {
    if (target.kind === "dir" && stat.kind !== "dir") throw new VfsError("EISDIR", formatPath(to));
    if (target.kind !== "dir" && stat.kind === "dir") throw new VfsError("ENOTDIR", formatPath(to));
    if (target.kind === "dir" && (await list(call, to)).length > 0) throw new VfsError("ENOTEMPTY", formatPath(to));
  }
  const failed = (error: unknown, path: CfsPath) => report(error, formatPath(path));
  const copied = await copyEntry(call, from, stat, to, { recursive: true, preserve: true, report: failed });
  if (!copied) {
    call.stderr.write(`cfs: move: copy to ${formatPath(to)} was incomplete; ${formatPath(from)} was kept\n`);
    return false;
  }
  return removeTree(call, from, stat, formatPath(from), { report });
}

// cp, mv

interface Operands {
  sources: string[];
  target: string;
  directory: boolean;
}

/** `-t 폴더`, `-T`, 마지막 인자에서 대상을 정한다. */
async function split(call: Invocation): Promise<Operands> {
  const names = await operands(call, call.args);
  const into = call.value("into");
  const target = into ?? names.pop();
  if (target === undefined) missingOperand();
  if (names.length === 0) throw new UsageError(`missing destination file operand after '${target}'`);
  const plain = call.has("notarget");
  let directory = !plain && (await isDirectory(call, call.resolve(target)));
  // `mv foo FOO` 는 자기 안으로 넣는 것이 아니라 이름 바꾸기다.
  if (directory && names.length === 1) {
    const [a, b] = [await tryStat(call, call.resolve(names[0]!)), await tryStat(call, call.resolve(target))];
    if (a && a.id === b?.id && call.fs.sameMount(call.resolve(names[0]!), call.resolve(target))) directory = false;
  }
  if (!directory && (into !== undefined || names.length > 1)) throw new UsageError(`target '${target}' is not a directory`);
  return { sources: names, target, directory };
}

async function cp(call: Invocation): Promise<number> {
  const { sources, target, directory } = await split(call);
  const recursive = call.has("recursive") || call.has("archive");
  const ask = confirmer(call);
  let status = 0;
  const report = (error: unknown, path?: string) => {
    call.report(error, path);
    status = 1;
  };
  const options: CopyOptions = {
    recursive,
    preserve: call.has("preserve") || call.has("archive"),
    overwrite: (to, existing, source) => {
      if (call.has("noclobber")) return false;
      if (call.has("update") && existing.mtime >= source.mtime) return false;
      return !call.has("interactive") || ask(`cp: overwrite '${formatPath(to)}'?`);
    },
    copied: (from, to) => {
      if (call.has("verbose")) call.stdout.write(`'${formatPath(from)}' -> '${formatPath(to)}'\n`);
    },
    report: (error, path) => report(error, formatPath(path)),
  };
  for (const name of sources) {
    try {
      let from = call.resolve(name);
      let stat = await call.fs.stat(from);
      // 적어 준 바로가기는 `-r` 이 아니면 대상을 복사한다.
      const own = stat.name;
      if (stat.kind === "symlink" && !recursive) ({ path: from, stat } = await canonical(call, from));
      if (stat.kind === "dir" && !recursive) {
        call.stderr.write(`cp: -r not specified; omitting directory '${name}'\n`);
        status = 1;
        continue;
      }
      let to = call.resolve(target);
      // `dir/.` 와 `.` 는 안의 것을 대상에 합친다.
      const merge = /(^|\/)\.$/.test(name) || own === "";
      if (directory && !merge) to = child(to, own);
      else if (!directory && to.trailingSlash && stat.kind !== "dir") throw new VfsError("ENOTDIR", target);
      await copyEntry(call, from, stat, to, options);
    } catch (error) {
      report(error, name);
    }
  }
  return status;
}

async function mv(call: Invocation): Promise<number> {
  const { sources, target, directory } = await split(call);
  const ask = confirmer(call);
  let status = 0;
  const report = (error: unknown, path?: string) => {
    call.report(error, path);
    status = 1;
  };
  for (const name of sources) {
    try {
      const from = call.resolve(name);
      const stat = await call.fs.stat(from);
      const base = call.resolve(target);
      const to = directory ? child(base, stat.name) : base;
      if (!directory && to.trailingSlash && stat.kind !== "dir") throw new VfsError("ENOTDIR", target);
      const existing = await tryStat(call, to);
      if (existing) {
        if (existing.id === stat.id && call.fs.sameMount(from, to)) {
          if (to.segments.at(-1) === stat.name) {
            throw new VfsError("EINVAL", name, { detail: `'${name}' and '${target}' are the same file` });
          }
        } else {
          if (call.has("noclobber")) continue;
          if (call.has("update") && existing.mtime >= stat.mtime) continue;
          if (call.has("interactive") && !ask(`mv: overwrite '${formatPath(to)}'?`)) continue;
        }
      }
      if ((await moveEntry(call, from, stat, to, report)) && call.has("verbose")) {
        call.stdout.write(`renamed '${formatPath(from)}' -> '${formatPath(to)}'\n`);
      }
    } catch (error) {
      report(error, name);
    }
  }
  return status;
}

async function install(call: Invocation): Promise<number> {
  if (call.has("mode")) call.stderr.write("cfs: install: permissions are not changed; -m ignored\n");
  if (call.has("makedirs")) {
    const names = await operands(call, call.args);
    if (names.length === 0) missingOperand();
    for (const name of names) await makeDirs(call, call.resolve(name));
    return 0;
  }
  if (call.has("parents")) {
    const into = call.value("into");
    const target = into ?? call.args.at(-1);
    if (target !== undefined) await makeDirs(call, into ? call.resolve(target) : parentOf(call.resolve(target)));
  }
  return cp(call);
}

/** util-linux `rename 찾을말 바꿀말 파일...`. 이름에서 처음 나온 곳만 바꾼다. */
async function rename(call: Invocation): Promise<number> {
  const [expression, replacement, ...rest] = call.args;
  if (expression === undefined || replacement === undefined || rest.length === 0) throw new UsageError("not enough arguments");
  let renamed = 0;
  let status = 0;
  for (const name of await operands(call, rest)) {
    try {
      const from = call.resolve(name);
      const stat = await call.fs.stat(from);
      const next = stat.name.replace(expression, () => replacement);
      if (next === stat.name) continue;
      if (next.includes("/") || next === "" || next === "." || next === "..") throw new VfsError("EINVAL", name);
      const to = child(parentOf(from), next);
      const existing = await tryStat(call, to);
      if (existing && existing.id !== stat.id && call.has("nooverwrite")) continue;
      if (!call.has("noact")) await call.fs.rename(from, to, true);
      if (call.has("verbose") || call.has("noact")) call.stdout.write(`\`${name}' -> \`${next}'\n`);
      renamed++;
    } catch (error) {
      call.report(error, name);
      status = 1;
    }
  }
  return status || (renamed > 0 ? 0 : 4);
}

// cmd

const count = (n: number, what: string) => `${String(n).padStart(9)} ${what}.\n`;

/** `ren *.txt *.md` 의 대상 패턴. 마지막 점 앞뒤를 따로 맞춘다. */
function renamed(name: string, pattern: string): string {
  if (!/[*?]/.test(pattern)) return pattern;
  const apply = (source: string, mask: string) => {
    const chars = [...source];
    let out = "";
    let at = 0;
    for (const c of mask) {
      if (c === "*") {
        out += chars.slice(at).join("");
        at = chars.length;
      } else {
        if (c === "?") out += chars[at] ?? "";
        else out += c;
        at++;
      }
    }
    return out;
  };
  const cut = (text: string): [string, string | undefined] => {
    const dot = text.lastIndexOf(".");
    return dot < 0 ? [text, undefined] : [text.slice(0, dot), text.slice(dot + 1)];
  };
  const [maskBase, maskExt] = cut(pattern);
  if (maskExt === undefined) return apply(name, pattern);
  const [base, ext] = cut(name);
  const tail = apply(ext ?? "", maskExt);
  return tail === "" ? apply(base, maskBase) : `${apply(base, maskBase)}.${tail}`;
}

/** cmd 의 원본 인자 하나: 파일, 폴더, 마지막 마디의 패턴. */
async function cmdSources(call: Invocation, arg: string): Promise<{ entries: Entry[]; wildcard: boolean; folder: boolean }> {
  const { dir, pattern } = splitPattern(arg);
  if (pattern === undefined) {
    const path = call.resolve(arg);
    const stat = await call.fs.stat(path);
    return { entries: [{ name: stat.name, path, stat }], wildcard: false, folder: stat.kind === "dir" };
  }
  const matches = nameMatcher(pattern);
  const entries: Entry[] = [];
  for (const start of hasWildcard(dir) ? await call.glob(dir) : [dir]) {
    entries.push(...(await list(call, call.resolve(start))).filter((e) => matches(e.name)));
  }
  if (entries.length === 0) throw new VfsError("ENOENT", arg);
  return { entries, wildcard: true, folder: false };
}

/** `a+b`, `a + b`, `f +,,` 를 묶음으로 나눈다. */
function plusGroups(args: readonly string[]): string[][] {
  const groups: string[][] = [];
  let joining = false;
  for (const arg of args) {
    const parts = arg.split("+").filter((p) => p !== "");
    if ((joining || arg.startsWith("+")) && groups.length > 0) groups.at(-1)!.push(...parts);
    else groups.push(parts);
    joining = arg.endsWith("+");
  }
  return groups;
}

async function copy(call: Invocation): Promise<number> {
  const [sourceArgs, targetArgs, ...extra] = plusGroups(call.args);
  if (!sourceArgs?.length || extra.length > 0) throw new UsageError("The syntax of the command is incorrect.");
  const ask = confirmer(call);
  // `copy /b f +,,` 는 시각만 바꾼다.
  if (sourceArgs.includes(",,")) {
    for (const name of sourceArgs.filter((a) => a !== ",,")) {
      const path = call.resolve(name);
      await call.fs.stat(path);
      await call.fs.utimens(path, new Date().toISOString());
    }
    call.stdout.write(count(1, "file(s) copied"));
    return 0;
  }
  const targetArg = targetArgs?.[0] ?? ".";
  const target = call.resolve(targetArg);
  const pattern = splitPattern(targetArg).pattern;
  const intoDir = pattern === undefined && (await isDirectory(call, target));
  const overwrite = (to: CfsPath) => !call.has("ask") || ask(`Overwrite ${show(call, to)}? (Yes/No/All):`);
  let copied = 0;
  let status = 0;
  const report = (error: unknown, path?: string) => {
    call.report(error, path);
    status = 1;
  };

  const files: Entry[] = [];
  let listed = false;
  for (const arg of sourceArgs) {
    try {
      // `copy nul f` 는 빈 파일이다.
      if (call.resolve(arg).drive === "dev") {
        const path = call.resolve(arg);
        files.push({ name: "nul", path, stat: await call.fs.stat(path) });
        continue;
      }
      let { entries, wildcard, folder } = await cmdSources(call, arg);
      if (folder) entries = await list(call, entries[0]!.path);
      listed ||= wildcard || folder;
      files.push(...entries.filter((e) => e.stat.kind !== "dir"));
    } catch (error) {
      report(error, arg);
    }
  }

  // 대상이 파일 하나인데 원본이 여럿이면 이어 붙인다.
  if (!intoDir && pattern === undefined && files.length > 1) {
    const parts: Uint8Array[] = [];
    for (const file of files) {
      try {
        parts.push(await call.fs.read(file.path));
        if (listed || sourceArgs.length > 1) call.stdout.write(`${show(call, file.path)}\n`);
      } catch (error) {
        report(error, show(call, file.path));
      }
    }
    if (status === 0 && overwrite(target)) {
      await call.fs.write(target, joinBytes(parts));
      copied = 1;
    }
  } else {
    for (const file of files) {
      const to = intoDir
        ? child(target, file.name)
        : pattern === undefined
          ? target
          : child(parentOf(target), renamed(file.name, pattern));
      if (samePath(call, to, file.path)) {
        call.stderr.write("The file cannot be copied onto itself.\n");
        status = 1;
        continue;
      }
      if (listed) call.stdout.write(`${show(call, file.path)}\n`);
      let skipped = false;
      const done = await copyEntry(call, file.path, file.stat, to, {
        recursive: false,
        preserve: file.stat.id !== "root:null",
        overwrite: (at) => !(skipped = !overwrite(at)),
        report: (error, path) => report(error, show(call, path)),
      });
      if (done && !skipped) copied++;
    }
  }
  call.stdout.write(count(copied, "file(s) copied"));
  return status;
}

async function move(call: Invocation): Promise<number> {
  if (call.args.length === 0 || call.args.length > 2) throw new UsageError("The syntax of the command is incorrect.");
  const [from, targetArg = "."] = call.args as [string, string?];
  const target = call.resolve(targetArg);
  const intoDir = await isDirectory(call, target);
  const ask = confirmer(call);
  let files = 0;
  let dirs = 0;
  let status = 0;
  const report = (error: unknown, path?: string) => {
    call.report(error, path);
    status = 1;
  };
  const sources: Entry[] = [];
  for (const arg of from.split(",").filter(Boolean)) {
    try {
      sources.push(...(await cmdSources(call, arg)).entries);
    } catch (error) {
      report(error, arg);
    }
  }
  if (!intoDir && sources.length > 1) throw new UsageError("Cannot move multiple files to a single file.");
  for (const source of sources) {
    try {
      // `move foo FOO` 는 이름 바꾸기다.
      const self = intoDir && samePath(call, source.path, target);
      const to = intoDir && !self ? child(target, source.name) : target;
      const existing = await tryStat(call, to);
      if (existing && existing.id !== source.stat.id && call.has("ask") && !ask(`Overwrite ${show(call, to)}? (Yes/No/All):`)) continue;
      if (!(await moveEntry(call, source.path, source.stat, to, report))) continue;
      if (source.stat.kind === "dir") dirs++;
      else files++;
    } catch (error) {
      report(error, source.name);
    }
  }
  if (files > 0 || dirs === 0) call.stdout.write(count(files, "file(s) moved"));
  if (dirs > 0) call.stdout.write(count(dirs, "dir(s) moved"));
  return status;
}

async function ren(call: Invocation): Promise<number> {
  const [from, next] = call.args;
  if (from === undefined || next === undefined || call.args.length > 2 || /[/\\:]/.test(next)) {
    throw new UsageError("The syntax of the command is incorrect.");
  }
  let status = 0;
  for (const source of (await cmdSources(call, from)).entries) {
    const to = child(parentOf(source.path), renamed(source.name, next));
    try {
      const existing = await tryStat(call, to);
      if (existing && existing.id !== source.stat.id) {
        call.stderr.write("A duplicate file name exists, or the file\ncannot be found.\n");
        status = 1;
        continue;
      }
      await call.fs.rename(source.path, to);
    } catch (error) {
      call.report(error, source.name);
      status = 1;
    }
  }
  return status;
}

async function xcopy(call: Invocation): Promise<number> {
  const [from, targetArg = "."] = call.args;
  if (from === undefined || call.args.length > 2) throw new UsageError("Invalid number of parameters");
  const { entries, wildcard, folder } = await cmdSources(call, from);
  const target = call.resolve(targetArg);
  const recursive = call.has("subdirs") || call.has("empty");
  const ask = confirmer(call);
  const copied: string[] = [];
  let status = 0;
  const options: CopyOptions = {
    recursive,
    preserve: true,
    filesOnly: !recursive,
    skipEmpty: !call.has("empty"),
    overwrite: (to) => !call.has("ask") || ask(`Overwrite ${show(call, to)} (Yes/No/All)?`),
    copied: (source, _, stat) => {
      if (stat.kind !== "dir") copied.push(show(call, source));
    },
    report: (error, path) => {
      call.report(error, show(call, path));
      status = 4;
    },
  };

  if (folder) {
    // 폴더를 주면 그 안의 것을 대상 폴더에 넣는다.
    const source = entries[0]!;
    await makeDirs(call, target);
    await copyEntry(call, source.path, source.stat, target, options);
  } else {
    const intoDir = call.has("directory") || targetArg.endsWith("\\") || targetArg.endsWith("/") || wildcard || (await isDirectory(call, target));
    if (intoDir) await makeDirs(call, target);
    for (const e of entries) {
      if (e.stat.kind === "dir" && !recursive) continue;
      await copyEntry(call, e.path, e.stat, intoDir ? child(target, e.name) : target, options);
    }
  }
  if (!call.has("quiet")) for (const path of copied) call.stdout.write(`${path}\n`);
  call.stdout.write(`${copied.length} File(s) copied\n`);
  return status || (copied.length > 0 ? 0 : 1);
}

/** 종료 값은 robocopy 를 따른다: 0 복사한 것 없음, 1 복사함, 8 실패 있음, 16 시작 못 함. */
async function robocopy(call: Invocation): Promise<number> {
  const [from, to, ...patterns] = call.args;
  if (from === undefined || to === undefined) {
    call.stderr.write("ERROR : No Destination Directory Specified.\n");
    return 16;
  }
  const source = call.resolve(from);
  const stat = await tryStat(call, source);
  if (stat?.kind !== "dir") {
    call.stderr.write(`ERROR : Invalid Source Directory ${show(call, source)}\n`);
    return 16;
  }
  const target = call.resolve(to);
  const matchers = patterns.map(nameMatcher);
  const moving = call.has("movefiles") || call.has("move");
  const copied: CfsPath[] = [];
  let skipped = 0;
  let failed = 0;
  await copyEntry(call, source, stat, target, {
    recursive: call.has("subdirs") || call.has("empty"),
    filesOnly: !(call.has("subdirs") || call.has("empty")),
    skipEmpty: call.has("subdirs") && !call.has("empty"),
    filter: matchers.length === 0 ? undefined : (name) => matchers.some((m) => m(name)),
    preserve: true,
    // 크기와 해시(없으면 시각)가 같은 파일은 건너뛴다.
    overwrite: (_, existing, file) => {
      const same = existing.size === file.size && (existing.hash && file.hash ? existing.hash.value === file.hash.value : existing.mtime === file.mtime);
      if (same) skipped++;
      return !same;
    },
    copied: (path, _, entry) => {
      if (entry.kind !== "dir") copied.push(path);
    },
    report: (error, path) => {
      call.report(error, show(call, path));
      failed++;
    },
  });
  if (moving) {
    for (const path of copied) await call.fs.unlink(path);
    if (call.has("move") && failed === 0) {
      const folders: CfsPath[] = [source];
      for await (const e of walk(call, source, formatPath(source), { onError: (error) => call.report(error) })) {
        if (e.stat.kind === "dir") folders.push(e.path);
      }
      // 깊은 것부터 비었으면 지운다. 남은 파일이 있는 폴더는 둔다.
      for (const path of folders.reverse()) {
        if (path.segments.length > 0 && (await list(call, path)).length === 0) await call.fs.rmdir(path);
      }
    }
  }
  if (!call.has("nosummary")) {
    if (!call.has("nofiles")) for (const path of copied) call.stdout.write(`\t${show(call, path)}\n`);
    call.stdout.write(`Files : ${copied.length} copied, ${skipped} skipped, ${failed} failed\n`);
  }
  return failed > 0 ? 8 : copied.length > 0 ? 1 : 0;
}

// PowerShell

interface PsTransfer {
  sources: string[];
  destination: string | undefined;
}

/** 원본은 `-Path`, 파이프, 위치 인자 순이고 마지막 위치 인자는 대상이다. */
async function psOperands(call: Invocation, key: "destination" | "newname"): Promise<PsTransfer> {
  refuseConfirm(call);
  const positional = [...call.args];
  const explicit = [...call.values("path"), ...call.values("literal")];
  const objects = explicit.length === 0 ? call.stdin.readObjects() : undefined;
  let destination = call.value(key);
  if (objects) {
    destination ??= positional.shift();
    const sources = objects.map((o) => String(getProperty(o, "FullName") ?? getProperty(o, "Path") ?? "")).filter(Boolean);
    return { sources, destination };
  }
  const head = explicit.length === 0 ? positional.splice(0, 1) : [];
  destination ??= positional.pop();
  const inputs = [...head, ...positional];
  const sources = await pathArgs(call, inputs);
  if (sources.length === 0) missingOperand();
  return { sources, destination };
}

function psFilter(call: Invocation): ((name: string) => boolean) | undefined {
  const only = call.values("filter").map(nameMatcher);
  const include = call.values("include").map(nameMatcher);
  const exclude = call.values("exclude").map(nameMatcher);
  if (only.length + include.length + exclude.length === 0) return undefined;
  return (name) =>
    only.every((m) => m(name)) && (include.length === 0 || include.some((m) => m(name))) && !exclude.some((m) => m(name));
}

async function passThru(call: Invocation, path: CfsPath): Promise<void> {
  if (call.has("passthru")) call.stdout.writeObject(statObject(await call.fs.stat(path), path));
}

const whatIf = (call: Invocation, operation: string, from: CfsPath, to: CfsPath) =>
  call.stdout.write(`What if: Performing the operation "${operation}" on target "Item: ${show(call, from)} Destination: ${show(call, to)}".\n`);

async function transferItem(call: Invocation, moving: boolean): Promise<number> {
  const { sources, destination = "." } = await psOperands(call, "destination");
  const report = reporter(call);
  let status = 0;
  const fail = (error: unknown, path?: string) => {
    report(error, path);
    status = 1;
  };
  const base = call.resolve(destination);
  const intoDir = await isDirectory(call, base);
  if (!intoDir && sources.length > 1) throw new VfsError("ENOTDIR", destination, { detail: "several sources need an existing directory" });
  const filter = psFilter(call);
  const force = call.has("force");

  for (const source of sources) {
    try {
      const from = call.resolve(source);
      const stat = await call.fs.stat(from);
      if (filter && !filter(stat.name) && (moving || stat.kind !== "dir")) continue;
      const to = intoDir && !samePath(call, from, base) && stat.name !== "" ? child(base, stat.name) : base;
      if (call.has("whatif")) {
        whatIf(call, moving ? "Move Item" : "Copy Item", from, to);
        continue;
      }
      if (moving) {
        const existing = await tryStat(call, to);
        if (existing && existing.id !== stat.id && !force) throw new VfsError("EEXIST", formatPath(to));
        if (await moveEntry(call, from, stat, to, fail)) await passThru(call, to);
        continue;
      }
      let refused = false;
      const done = await copyEntry(call, from, stat, to, {
        recursive: true,
        preserve: true,
        filter: stat.kind === "dir" ? filter : undefined,
        // `-Recurse` 없이 폴더를 복사하면 빈 폴더만 생긴다.
        ...(stat.kind === "dir" && !call.has("recurse") ? { filesOnly: true, filter: () => false } : {}),
        overwrite: (at, existing) => {
          if (!existing.readOnly || force) return true;
          fail(new VfsError("EACCES", formatPath(at)), formatPath(at));
          refused = true;
          return false;
        },
        report: (error, path) => fail(error, formatPath(path)),
      });
      if (done && !refused) await passThru(call, to);
    } catch (error) {
      fail(error, source);
    }
  }
  return status;
}

async function renameItem(call: Invocation): Promise<number> {
  const { sources, destination } = await psOperands(call, "newname");
  if (destination === undefined) missingOperand();
  if (/[/\\]/.test(destination)) {
    throw new UsageError("Cannot rename the specified target, because it represents a path or device name.");
  }
  const report = reporter(call);
  let status = 0;
  for (const source of sources) {
    try {
      const from = call.resolve(source);
      const stat = await call.fs.stat(from);
      const to = child(parentOf(from), nfc(destination));
      const existing = await tryStat(call, to);
      if (existing && (existing.id !== stat.id || destination === stat.name)) throw new VfsError("EEXIST", formatPath(to));
      if (call.has("whatif")) {
        whatIf(call, "Rename Item", from, to);
        continue;
      }
      await call.fs.rename(from, to);
      await passThru(call, to);
    } catch (error) {
      report(error, source);
      status = 1;
    }
  }
  return status;
}

export function registerTransfer(registry: CommandRegistry): void {
  const flag = (key: string, ...posix: string[]) => ({ key, posix });
  const into = { key: "into", posix: ["-t", "--target-directory"], value: true };
  const shared = [
    flag("force", "-f", "--force"),
    flag("noclobber", "-n", "--no-clobber"),
    flag("interactive", "-i", "--interactive"),
    flag("update", "-u", "--update"),
    flag("verbose", "-v", "--verbose"),
    flag("notarget", "-T", "--no-target-directory"),
    into,
  ];
  registry.register({
    names: { posix: ["cp"] },
    options: [
      ...shared,
      flag("recursive", "-r", "-R", "--recursive"),
      flag("archive", "-a", "--archive"),
      flag("preserve", "-p", "--preserve"),
      flag("links", "-d", "-P", "-L", "-H", "--no-dereference", "--dereference"),
    ],
    run: cp,
  });
  registry.register({ names: { posix: ["mv"] }, options: shared, run: mv });
  registry.register({
    names: { posix: ["install"] },
    options: [
      flag("verbose", "-v", "--verbose"),
      flag("notarget", "-T", "--no-target-directory"),
      flag("preserve", "-p", "--preserve-timestamps"),
      flag("makedirs", "-d", "--directory"),
      flag("parents", "-D"),
      flag("compare", "-C", "--compare"),
      { key: "mode", posix: ["-m", "--mode"], value: true },
      into,
    ],
    run: install,
  });
  registry.register({
    names: { posix: ["rename"] },
    options: [
      flag("verbose", "-v", "--verbose"),
      flag("noact", "-n", "--no-act"),
      flag("nooverwrite", "-o", "--no-overwrite"),
    ],
    run: rename,
  });

  const yes = [
    { key: "yes", cmd: ["/y"] },
    { key: "ask", cmd: ["/-y"] },
  ];
  registry.register({
    names: { cmd: ["copy"] },
    options: [...yes, ...["/a", "/b", "/d", "/v", "/z", "/n", "/l"].map((s) => ({ key: s, cmd: [s] }))],
    noGlob: true,
    run: copy,
  });
  registry.register({ names: { cmd: ["move"] }, options: yes, noGlob: true, run: move });
  registry.register({ names: { cmd: ["ren", "rename"] }, noGlob: true, run: ren });
  registry.register({
    names: { cmd: ["xcopy"] },
    options: [
      ...yes,
      { key: "subdirs", cmd: ["/s"] },
      { key: "empty", cmd: ["/e"] },
      { key: "directory", cmd: ["/i"] },
      { key: "quiet", cmd: ["/q"] },
      ...["/h", "/r", "/k", "/c", "/f", "/v"].map((s) => ({ key: s, cmd: [s] })),
    ],
    noGlob: true,
    run: xcopy,
  });
  registry.register({
    names: { cmd: ["robocopy"] },
    options: [
      { key: "subdirs", cmd: ["/s"] },
      { key: "empty", cmd: ["/e"] },
      { key: "movefiles", cmd: ["/mov"] },
      { key: "move", cmd: ["/move"] },
      { key: "nofiles", cmd: ["/nfl"] },
      { key: "nosummary", cmd: ["/njs"] },
      ...["/njh", "/ndl", "/np", "/nc", "/ns"].map((s) => ({ key: s, cmd: [s] })),
      { key: "retry", cmd: ["/r"], value: true },
      { key: "wait", cmd: ["/w"], value: true },
    ],
    noGlob: true,
    run: robocopy,
  });

  const items = [
    ...PATH_OPTIONS,
    ...PS_COMMON,
    { key: "passthru", powershell: ["-PassThru"] },
    { key: "filter", powershell: ["-Filter"], value: true },
    { key: "include", powershell: ["-Include"], value: true },
    { key: "exclude", powershell: ["-Exclude"], value: true },
  ];
  const destination = { key: "destination", powershell: ["-Destination"], value: true };
  registry.register({
    names: { powershell: ["Copy-Item"] },
    options: [...items, destination, { key: "recurse", powershell: ["-Recurse"] }, { key: "container", powershell: ["-Container"] }],
    noGlob: true,
    run: (call) => transferItem(call, false),
  });
  registry.register({
    names: { powershell: ["Move-Item"] },
    options: [...items, destination],
    noGlob: true,
    run: (call) => transferItem(call, true),
  });
  registry.register({
    names: { powershell: ["Rename-Item"] },
    options: [...PATH_OPTIONS, ...PS_COMMON, { key: "passthru", powershell: ["-PassThru"] }, { key: "newname", powershell: ["-NewName"], value: true }],
    noGlob: true,
    run: renameItem,
  });
}
