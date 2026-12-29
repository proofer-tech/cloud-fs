// 찾기: find, locate, whereis, where, forfiles.
//
// posix `find` 의 조건식은 posix-find.ts 에 있다.

import { UsageError, type CommandRegistry, type Invocation } from "../shell/registry.js";
import { VfsError } from "../vfs/errors.js";
import type { Stat } from "../vfs/ops.js";
import { formatPath, type CfsPath } from "../vfs/path.js";
import { entryJson, nameMatcher, takeJson, walk, writeJson, type WalkEntry } from "./common.js";
import { find } from "./posix-find.js";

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
    for await (const e of walk(call, path, formatPath(path).replace(/\/$/, ""), { onError, ahead: true })) {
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
  for await (const e of walk(call, root, formatPath(root).replace(/\/$/, ""), { onError, ahead: true })) {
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
  for await (const e of walk(call, root, formatPath(root), { onError, maxDepth: top === undefined ? 1 : undefined, ahead: true })) {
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
    // cmd 의 echo 는 인자를 그대로 잇는다. `/c` 에서 나눈 단어를 여기서 한 덩어리로 만든다.
    const head = template[0]?.toLowerCase();
    const at = head === "if" || echo ? template.findIndex((word) => /^echo[.(]?$/i.test(word)) : -1;
    const run = at >= 0 && argv.length > at + 2 ? [...argv.slice(0, at + 1), argv.slice(at + 1).join(" ")] : argv;
    if ((await call.run(run)) !== 0) status = 1;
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
