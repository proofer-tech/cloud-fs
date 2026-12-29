// 목록과 트리: ls, dir, Get-ChildItem, tree. 방언마다 출력 형식이 다르고 폴더 훑기는 `common.ts` 를 쓴다.

import { linkTarget } from "../shell/fs.js";
import { statObject } from "../shell/objects.js";
import { UsageError, type CommandRegistry, type Invocation } from "../shell/registry.js";
import { isVfsError } from "../vfs/errors.js";
import { quoteForCmd } from "../vfs/names.js";
import type { Stat } from "../vfs/ops.js";
import { formatPath, type CfsPath } from "../vfs/path.js";
import {
  byName,
  canonical,
  child,
  childLabel,
  count,
  dropColor,
  entryJson,
  hasWildcard,
  JSON_OPTION,
  list,
  nameMatcher,
  PATH_OPTIONS,
  rewritten,
  splitPattern,
  takeJson,
  walk,
  writeJson,
  type Entry,
} from "./common.js";
import { modeText } from "./exist.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** 여섯 달 안이면 시각을, 아니면 연도를 보인다. 시각은 UTC 다. */
export function lsDate(iso: string): string {
  const date = new Date(iso);
  const recent = Math.abs(Date.now() - date.getTime()) < 183 * 24 * 3600 * 1000;
  const tail = recent ? date.toISOString().slice(11, 16) : String(date.getUTCFullYear()).padStart(5);
  return `${MONTHS[date.getUTCMonth()]} ${String(date.getUTCDate()).padStart(2)} ${tail}`;
}

function human(size: number): string {
  if (size < 1024) return String(size);
  let value = size;
  for (const unit of "KMGT") {
    value /= 1024;
    if (value < 1024 || unit === "T") return `${value < 10 ? (Math.ceil(value * 10) / 10).toFixed(1) : Math.ceil(value)}${unit}`;
  }
  return String(size);
}

interface Named {
  name: string;
  path: CfsPath;
  stat: Stat;
}

async function ls(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  const all = call.has("all") || call.has("almost");
  const long = call.has("long") || call.has("numeric") || call.has("noGroup") || call.has("noOwner");
  const found: unknown[] = [];
  let status = 0;

  const order = (entries: Named[]) => {
    const key = call.has("size") ? (e: Named) => -e.stat.size : call.has("time") ? (e: Named) => -Date.parse(e.stat.mtime) : undefined;
    if (!call.has("unsorted")) {
      entries.sort((a, b) => (key ? key(a) - key(b) : 0) || byName(a.name, b.name));
      if (call.has("extension")) entries.sort((a, b) => byName(extension(a.name), extension(b.name)));
    }
    if (call.has("reverse")) entries.reverse();
    return entries;
  };
  const suffix = (stat: Stat) =>
    call.has("classify") || call.has("slash")
      ? stat.kind === "dir"
        ? "/"
        : stat.kind === "symlink" && call.has("classify")
          ? "@"
          : ""
      : "";

  const print = async (entries: Named[], total: boolean) => {
    if (json) {
      for (const e of entries) found.push(entryJson(e.path, e.stat));
      return;
    }
    const size = (s: Stat) => (call.has("human") ? human(s.size) : String(s.size));
    const width = entries.reduce((w, e) => Math.max(w, size(e.stat).length), 1);
    if (long && total) {
      const blocks = entries.reduce((sum, e) => sum + Math.ceil(e.stat.size / 4096) * 4, 0);
      call.stdout.write(`total ${call.has("human") ? human(blocks * 1024) : blocks}\n`);
    }
    for (const e of entries) {
      const id = call.has("inode") ? `${e.stat.id} ` : "";
      if (!long) {
        call.stdout.write(`${id}${e.name}${suffix(e.stat)}\n`);
        continue;
      }
      let target = "";
      if (e.stat.kind === "symlink") {
        // 대상을 읽지 못해도 이 항목과 나머지를 보여 준다.
        try {
          const to = await call.fs.at(e.path, linkTarget);
          if (to !== undefined) target = ` -> ${formatPath({ ...e.path, segments: to.split("/").filter(Boolean) })}`;
        } catch (error) {
          if (!isVfsError(error)) throw error;
          call.report(error, formatPath(e.path));
          status ||= 1;
        }
      }
      const owner = call.has("noOwner") ? "" : " cfs";
      const group = call.has("noGroup") ? "" : " cfs";
      call.stdout.write(
        `${id}${modeText(e.stat)} 1${owner}${group} ${size(e.stat).padStart(width)} ${lsDate(e.stat.mtime)} ${e.name}${suffix(e.stat)}${target}\n`,
      );
    }
  };

  const files: Named[] = [];
  const dirs: { label: string; path: CfsPath; stat: Stat }[] = [];
  const targets = args.length > 0 ? args : ["."];
  for (const arg of targets) {
    try {
      const path = call.resolve(arg);
      let stat = await call.fs.stat(path);
      // 폴더를 가리키는 바로가기는 `-l`, `-d` 가 아니면 따라간다.
      if (stat.kind === "symlink" && !long && !call.has("directory")) stat = (await canonical(call, path)).stat;
      if (stat.kind === "dir" && !call.has("directory")) dirs.push({ label: arg, path, stat });
      else files.push({ name: arg, path, stat });
    } catch (error) {
      call.report(error, arg);
      status = 2;
    }
  }

  await print(order(files), false);
  let printed = files.length > 0;
  const headed = targets.length > 1 || call.has("recursive");
  const visit = async (label: string, path: CfsPath, stat: Stat): Promise<void> => {
    let entries: Named[];
    try {
      entries = await list(call, path);
    } catch (error) {
      call.report(error, label);
      status = 2;
      return;
    }
    if (!all) entries = entries.filter((e) => !e.name.startsWith("."));
    if (call.has("all")) {
      entries.push({ name: ".", path, stat }, { name: "..", path: { ...path, segments: path.segments.slice(0, -1) }, stat });
    }
    order(entries);
    if (headed && !json) call.stdout.write(`${printed ? "\n" : ""}${label}:\n`);
    printed = true;
    await print(entries, true);
    if (!call.has("recursive")) return;
    for (const e of entries) {
      if (e.stat.kind === "dir" && e.name !== "." && e.name !== "..") await visit(childLabel(label, e.name), e.path, e.stat);
    }
  };
  for (const dir of order(dirs.map((d) => ({ ...d, name: d.label })))) await visit(dir.name, dir.path, dir.stat);
  if (json) writeJson(call, found);
  return status;
}

const extension = (name: string) => (name.lastIndexOf(".") > 0 ? name.slice(name.lastIndexOf(".")) : "");

// cmd dir

const SWITCH = /^\/(-c|[sbqwpn4x]|a(:?[-dhsrail]*)|o(:?[-nsdge]*))$/i;

interface DirSwitches {
  flags: Set<string>;
  attributes?: string;
  order: string;
  paths: string[];
  json: boolean;
}

function dirSwitches(args: readonly string[]): DirSwitches {
  const out: DirSwitches = { flags: new Set(), order: "n", paths: [], json: false };
  for (const arg of args) {
    if (arg === "--json" || arg.toLowerCase() === "/json") {
      out.json = true;
      continue;
    }
    const pieces = arg.split(/(?=\/)/);
    if (!arg.startsWith("/") || !pieces.every((p) => SWITCH.test(p))) {
      if (/^\/[A-Za-z?]$/.test(arg)) throw new UsageError(`Invalid switch - "${arg.slice(1)}".`);
      out.paths.push(arg);
      continue;
    }
    for (const piece of pieces) {
      const body = piece.slice(1).toLowerCase();
      if (body.startsWith("a")) out.attributes = body.slice(1).replace(":", "");
      else if (body.startsWith("o")) out.order = body.slice(1).replace(":", "") || "gn";
      else out.flags.add(body);
    }
  }
  return out;
}

const comma = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

function dirDate(iso: string): string {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, "0");
  const hour = d.getUTCHours();
  return `${two(d.getUTCMonth() + 1)}/${two(d.getUTCDate())}/${d.getUTCFullYear()}  ${two(hour % 12 || 12)}:${two(d.getUTCMinutes())} ${hour < 12 ? "AM" : "PM"}`;
}

function dirFilter({ attributes }: DirSwitches): (e: Entry) => boolean {
  const wanted = attributes ?? "";
  return (e) => {
    for (const [, not, key] of wanted.matchAll(/(-?)([dr])/g)) {
      const has = key === "d" ? e.stat.kind === "dir" : e.stat.readOnly;
      if (has === (not === "-")) return false;
    }
    return true;
  };
}

function dirSort(entries: Entry[], order: string): Entry[] {
  const keys = [...order.matchAll(/(-?)([nsdge])/g)];
  const value = (e: Entry, key: string): string | number =>
    key === "n" ? e.name.toLowerCase() : key === "s" ? e.stat.size : key === "d" ? e.stat.mtime : key === "g" ? (e.stat.kind === "dir" ? 0 : 1) : extension(e.name).toLowerCase();
  return entries.sort((a, b) => {
    for (const [, reverse, key] of keys) {
      const x = value(a, key!);
      const y = value(b, key!);
      if (x !== y) return (x < y ? -1 : 1) * (reverse ? -1 : 1);
    }
    return byName(a.name.toLowerCase(), b.name.toLowerCase());
  });
}

async function cmdDir(call: Invocation): Promise<number> {
  const switches = dirSwitches(call.args);
  const bare = switches.flags.has("b");
  const recursive = switches.flags.has("s");
  const keep = dirFilter(switches);
  const found: unknown[] = [];
  const total = { files: 0, bytes: 0 };
  let matched = false;
  let status = 0;

  const shown = (path: CfsPath) => formatPath(path, "cmd");
  const line = (e: Entry) =>
    `${dirDate(e.stat.mtime)}    ${e.stat.kind === "dir" ? "<DIR>         " : comma(e.stat.size).padStart(14)} ${quoteForCmd(e.name)}\n`;

  const block = (dir: CfsPath, entries: Entry[]) => {
    matched = true;
    if (switches.json) {
      for (const e of entries) found.push(entryJson(e.path, e.stat));
      return;
    }
    if (bare) {
      // `/s /b` 는 전체 경로, `/b` 만이면 이름이다.
      for (const e of entries) call.stdout.write(`${recursive ? shown(e.path) : quoteForCmd(e.name)}\n`);
      return;
    }
    const files = entries.filter((e) => e.stat.kind !== "dir");
    const bytes = files.reduce((sum, e) => sum + e.stat.size, 0);
    total.files += files.length;
    total.bytes += bytes;
    call.stdout.write(` Directory of ${shown(dir)}\n\n${entries.map(line).join("")}`);
    call.stdout.write(`${String(files.length).padStart(16)} File(s) ${comma(bytes).padStart(14)} bytes\n`);
    if (!recursive) call.stdout.write(`${String(entries.length - files.length).padStart(16)} Dir(s)\n`);
    else call.stdout.write("\n");
  };

  for (const arg of switches.paths.length > 0 ? switches.paths : ["."]) {
    let { dir, pattern } = splitPattern(arg);
    try {
      // 앞 마디의 와일드카드는 해석기가 푼다.
      for (const start of hasWildcard(dir) ? await call.glob(dir) : [dir]) {
        let root = call.resolve(start);
        const stat = await call.fs.stat(root);
        if (stat.kind !== "dir") {
          const parent = { ...root, segments: root.segments.slice(0, -1) };
          block(parent, [{ name: stat.name, path: root, stat }]);
          continue;
        }
        const matches = nameMatcher(pattern ?? "*");
        const visit = async (at: CfsPath): Promise<void> => {
          const entries = await list(call, at);
          const hits = dirSort(entries.filter((e) => matches(e.name) && keep(e)), switches.order);
          if (hits.length > 0) block(at, hits);
          if (!recursive) return;
          for (const e of entries) {
            if (e.stat.kind !== "dir") continue;
            try {
              await visit(e.path);
            } catch (error) {
              call.report(error, shown(e.path));
              status = 1;
            }
          }
        };
        await visit(root);
        // 빈 폴더를 그냥 `dir` 한 것은 실패가 아니다.
        if (!matched && pattern === undefined && switches.attributes === undefined && !recursive) block(root, []);
      }
    } catch (error) {
      // 상위 폴더는 있고 이름만 없으면 cmd 는 `File Not Found` 라고 한다.
      const path = call.resolve(arg);
      const parent = { ...path, segments: path.segments.slice(0, -1) };
      if (isVfsError(error, "ENOENT") && (await call.fs.stat(parent).catch(() => undefined))) call.stderr.write("File Not Found\n");
      else call.report(error, arg);
      status = 1;
    }
  }

  if (switches.json) writeJson(call, found);
  else if (!matched && status === 0) {
    call.stderr.write("File Not Found\n");
    status = 1;
  } else if (recursive && !bare && matched) {
    call.stdout.write(`     Total Files Listed:\n${String(total.files).padStart(16)} File(s) ${comma(total.bytes).padStart(14)} bytes\n`);
  }
  return status;
}

// Get-ChildItem

async function childItems(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  const literal = call.values("literal");
  const positional = [...args];
  let paths = [...call.values("path"), ...literal];
  if (paths.length === 0) paths = positional.splice(0, 1);
  if (paths.length === 0) paths = ["."];
  const filter = call.value("filter") ?? positional.shift();
  if (positional.length > 0) throw new UsageError(`A positional parameter cannot be found that accepts argument '${positional[0]}'.`);
  const include = call.values("include").map(nameMatcher);
  const exclude = call.values("exclude").map(nameMatcher);
  const depth = call.value("depth");
  const recursive = call.has("recurse") || depth !== undefined;
  const found: unknown[] = [];
  let status = 0;

  const emit = (e: Entry, relative: string) => {
    if (json) found.push(entryJson(e.path, e.stat));
    else if (call.has("name")) call.stdout.write(`${relative}\n`);
    else {
      const object = statObject(e.stat, e.path);
      // 여러 폴더가 섞이면 이름만으로는 어디인지 알 수 없다.
      if (recursive) object.view = ["Mode", "LastWriteTime", "Length", "FullName"];
      call.stdout.writeObject(object);
    }
  };
  const wanted = (e: Entry, pattern: ((name: string) => boolean)[]) =>
    pattern.every((m) => m(e.name)) &&
    (include.length === 0 || include.some((m) => m(e.name))) &&
    !exclude.some((m) => m(e.name)) &&
    !(call.has("file") && e.stat.kind === "dir") &&
    !(call.has("directory") && e.stat.kind !== "dir");

  for (const arg of paths) {
    const split = literal.includes(arg) ? { dir: arg, pattern: undefined } : splitPattern(arg);
    const matchers = [split.pattern, filter].filter((p): p is string => p !== undefined).map(nameMatcher);
    try {
      for (const start of !literal.includes(arg) && hasWildcard(split.dir) ? await call.glob(split.dir) : [split.dir]) {
        const root = call.resolve(start);
        const stat = await call.fs.stat(root);
        if (stat.kind !== "dir") {
          const e = { name: stat.name, path: root, stat };
          if (wanted(e, matchers)) emit(e, stat.name);
          continue;
        }
        if (!recursive) {
          for (const e of await list(call, root)) if (wanted(e, matchers)) emit(e, e.name);
          continue;
        }
        const options = {
          maxDepth: depth === undefined ? undefined : count(depth, "depth") + 1,
          ahead: true,
          onError: (error: unknown, label: string) => {
            call.report(error, label);
            status = 1;
          },
        };
        for await (const e of walk(call, root, formatPath(root), options)) {
          if (wanted(e, matchers)) emit(e, e.path.segments.slice(root.segments.length).join("\\"));
        }
      }
    } catch (error) {
      call.report(error, arg);
      status = 1;
    }
  }
  if (json) writeJson(call, found);
  return status;
}

// tree

async function tree(call: Invocation): Promise<number> {
  const windows = call.dialect === "cmd";
  const { json, args } = takeJson(call);
  const limit = call.value("level");
  const maxDepth = limit === undefined ? Infinity : count(limit, "level");
  if (maxDepth < 1) throw new UsageError("Invalid level, must be greater than 0.");
  const files = windows ? call.has("files") : !call.has("dirsonly");
  const [branch, last, pipe] = !windows ? ["├── ", "└── ", "│   "] : call.has("ascii") ? ["+---", "\\---", "|   "] : ["├───", "└───", "│   "];
  const total = { dirs: 0, files: 0 };
  const found: unknown[] = [];
  let status = 0;

  const visit = async (path: CfsPath, label: string, indent: string, depth: number): Promise<Record<string, unknown>[]> => {
    let entries: Entry[];
    try {
      entries = await list(call, path);
    } catch (error) {
      call.report(error, label);
      status = windows ? 1 : 2;
      return [];
    }
    entries = entries.filter((e) => (windows || call.has("all") || !e.name.startsWith(".")) && (files || e.stat.kind === "dir"));
    const out: Record<string, unknown>[] = [];
    for (const [i, e] of entries.entries()) {
      const end = i === entries.length - 1;
      const dir = e.stat.kind === "dir";
      total[dir ? "dirs" : "files"]++;
      if (!json) call.stdout.write(`${indent}${end ? last : branch}${call.has("full") ? childLabel(label, e.name) : e.name}\n`);
      const node = entryJson(e.path, e.stat);
      if (dir && depth < maxDepth) node.contents = await visit(e.path, childLabel(label, e.name), indent + (end ? "    " : pipe), depth + 1);
      out.push(node);
    }
    return out;
  };

  for (const arg of args.length > 0 ? args : ["."]) {
    try {
      const path = call.resolve(arg);
      const stat = await call.fs.stat(path);
      if (stat.kind !== "dir") {
        call.stderr.write(windows ? `Invalid path - ${formatPath(path, "cmd")}\nNo subfolders exist\n` : `${arg}  [error opening dir]\n`);
        status = windows ? 1 : 2;
        continue;
      }
      if (!json) call.stdout.write(windows ? `Folder PATH listing\n${formatPath(path, "cmd")}\n` : `${arg}\n`);
      const contents = await visit(path, arg, "", 1);
      // tree 2.x 는 항목이 있는 시작 폴더도 폴더 수에 넣는다.
      if (!windows && contents.length > 0) total.dirs++;
      found.push({ ...entryJson(path, stat), contents });
    } catch (error) {
      call.report(error, arg);
      status = windows ? 1 : 2;
    }
  }
  if (json) writeJson(call, found);
  else if (!windows) {
    const dirs = `${total.dirs} director${total.dirs === 1 ? "y" : "ies"}`;
    call.stdout.write(`\n${dirs}${files ? `, ${total.files} file${total.files === 1 ? "" : "s"}` : ""}\n`);
  }
  return status;
}

export function registerList(registry: CommandRegistry): void {
  const flag = (key: string, ...posix: string[]) => ({ key, posix });
  const lsSpec = {
    names: { posix: ["ls", "dir", "vdir"] },
    options: [
      flag("long", "-l"),
      flag("all", "-a", "--all"),
      flag("almost", "-A", "--almost-all"),
      flag("single", "-1"),
      flag("recursive", "-R", "--recursive"),
      flag("directory", "-d", "--directory"),
      flag("human", "-h", "--human-readable"),
      flag("size", "-S"),
      flag("time", "-t"),
      flag("reverse", "-r", "--reverse"),
      flag("classify", "-F", "--classify"),
      flag("slash", "-p"),
      flag("numeric", "-n", "--numeric-uid-gid"),
      flag("noGroup", "-o"),
      flag("noOwner", "-g"),
      flag("inode", "-i", "--inode"),
      flag("unsorted", "-U"),
      flag("extension", "-X"),
      JSON_OPTION,
    ],
    run: ls,
    };
  registry.register(rewritten(lsSpec, dropColor));
  registry.register({ names: { cmd: ["dir"] }, raw: true, noGlob: true, run: cmdDir });
  registry.register({
    names: { powershell: ["Get-ChildItem"] },
    options: [
      ...PATH_OPTIONS,
      { key: "filter", powershell: ["-Filter"], value: true },
      { key: "include", powershell: ["-Include"], value: true },
      { key: "exclude", powershell: ["-Exclude"], value: true },
      { key: "recurse", powershell: ["-Recurse", "-s"] },
      { key: "depth", powershell: ["-Depth"], value: true },
      { key: "file", powershell: ["-File"] },
      { key: "directory", powershell: ["-Directory"] },
      { key: "name", powershell: ["-Name"] },
      { key: "force", powershell: ["-Force"] },
      JSON_OPTION,
    ],
    noGlob: true,
    run: childItems,
  });
  registry.register({
    names: { posix: ["tree"] },
    options: [
      flag("all", "-a"),
      flag("dirsonly", "-d"),
      flag("full", "-f"),
      { key: "level", posix: ["-L"], value: true },
      JSON_OPTION,
    ],
    run: tree,
  });
  registry.register({
    names: { cmd: ["tree"] },
    options: [{ key: "files", cmd: ["/f"] }, { key: "ascii", cmd: ["/a"] }, JSON_OPTION],
    run: tree,
  });
}
