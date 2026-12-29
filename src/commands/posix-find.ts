// posix `find`. GNU findutils 의 조건식 문법을 가상 파일시스템 위에서 평가한다.
// 순회하면서 액션을 바로 실행하므로 `-exec ;` 의 종료 코드가 조건이 되고 `-quit` 이 순회를 끝낸다.
// `-exec` 류의 뒤 명령은 cloud-fs 해석기가 돌린다. 외부 프로세스는 없다.

import { createHash } from "node:crypto";

import { linkTarget } from "../shell/fs.js";
import { concat, Input } from "../shell/io.js";
import { segmentRegExp } from "../shell/glob.js";
import { UsageError, type Invocation } from "../shell/registry.js";
import { isVfsError, VfsError } from "../vfs/errors.js";
import { nfc } from "../vfs/names.js";
import type { Stat } from "../vfs/ops.js";
import { formatPath, type CfsPath } from "../vfs/path.js";
import { canonical, childLabel, encoder, entryJson, list, listing, writeJson, type Entry } from "./common.js";
import { lsDate } from "./list.js";
import { compile } from "./search.js";

/** 한 번의 find 가 `-exec` 류로 부를 수 있는 명령 수. */
const MAX_EXEC = 100_000;
const DAY = 86_400_000;

interface Node {
  path: CfsPath;
  /** 출력에 쓰는 경로. 시작 경로 표기에 이어 붙인다. */
  label: string;
  name: string;
  stat: Stat;
  depth: number;
  start: string;
}

type Test = (node: Node) => boolean | Promise<boolean>;

/** `quit` 이 켜지면 순회를 멈춘다. */
interface State {
  prune: boolean;
  quit: boolean;
  status: number;
  execs: number;
}

interface Sink {
  path: CfsPath | "stdout" | "stderr";
  chunks: Uint8Array[];
}

interface Batch {
  command: string[];
  /** execdir 는 폴더마다 따로 모은다. */
  groups: Map<string, { cwd?: CfsPath; names: string[] }>;
}

interface Program {
  test: Test;
  starts: string[];
  minDepth: number;
  maxDepth: number;
  depthFirst: boolean;
  batches: Batch[];
  sinks: Map<string, Sink>;
  found?: Node[];
}

const bytes = (text: string) => encoder.encode(text);

const bad = (message: string) => new UsageError(message);

const isFile = (stat: Stat) => stat.kind === "file" || stat.kind === "native";

const mode = (stat: Stat) => (stat.kind === "dir" ? (stat.readOnly ? 0o555 : 0o755) : stat.readOnly ? 0o444 : 0o644);

const permText = (stat: Stat) => {
  const m = mode(stat);
  const type = stat.kind === "dir" ? "d" : stat.kind === "symlink" ? "l" : "-";
  return type + [6, 3, 0].map((s) => `${m & (4 << s) ? "r" : "-"}${m & (2 << s) ? "w" : "-"}${m & (1 << s) ? "x" : "-"}`).join("");
};

/** 서비스에는 inode 가 없어 id 에서 만든 수를 쓴다. */
const inode = (stat: Stat) => createHash("sha1").update(stat.id).digest().readUInt32BE(0);

/** `+n` 은 초과, `-n` 은 미만, `n` 은 같음. */
function numeric(text: string, predicate: string): (value: number) => boolean {
  const found = /^([+-]?)(\d+)$/.exec(text);
  if (!found) throw bad(`invalid argument '${text}' to '${predicate}'`);
  const n = Number(found[2]);
  if (found[1] === "+") return (v) => v > n;
  if (found[1] === "-") return (v) => v < n;
  return (v) => v === n;
}

function glob(pattern: string, ignoreCase: boolean): (text: string) => boolean {
  const regexp = segmentRegExp(pattern, ignoreCase);
  if (regexp) return (text) => regexp.test(nfc(text));
  const fold = (s: string) => (ignoreCase ? nfc(s).toLowerCase() : nfc(s));
  const literal = fold(pattern.replace(/\\(.)/gs, "$1"));
  return (text) => fold(text) === literal;
}

/** findutils 의 기본(emacs) 문법은 `\(`, `\)`, `\|` 가 묶음이고 맨 글자 `(){}|` 는 글자다. */
const emacs = (pattern: string) =>
  pattern.replace(/\\([\s\S])|([(){}|])/g, (_, escaped: string | undefined, plain: string | undefined) => {
    if (plain !== undefined) return `\\${plain}`;
    return "()|".includes(escaped!) ? escaped! : `\\${escaped}`;
  });

/** `-newermt` 의 시각. 시간대를 안 적으면 UTC 다. */
function parseTime(text: string, now: number): number {
  const value = text.trim();
  if (/^@\d+(\.\d+)?$/.test(value)) return Number(value.slice(1)) * 1000;
  const today = now - (now % DAY);
  if (value === "now") return now;
  if (value === "today") return today;
  if (value === "yesterday") return today - DAY;
  const ago = /^(\d+) *(second|sec|minute|min|hour|day|week)s? +ago$/i.exec(value);
  if (ago) {
    const unit = { second: 1000, sec: 1000, minute: 60_000, min: 60_000, hour: 3_600_000, day: DAY, week: 7 * DAY };
    return now - Number(ago[1]) * unit[ago[2]!.toLowerCase() as keyof typeof unit];
  }
  const iso = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))? *(Z|[+-]\d{2}:?\d{2})?$/.exec(value);
  const zone = iso?.[3]?.replace(/^([+-]\d{2})(\d{2})$/, "$1:$2") ?? "Z";
  const time = iso ? Date.parse(`${iso[1]}T${iso[2] ?? "00:00"}${zone}`) : Number.NaN;
  if (Number.isNaN(time)) throw bad(`I cannot figure out how to interpret '${text}' as a date or time`);
  return time;
}

const escapes = (text: string) =>
  text.replace(/\\([0-7]{1,3}|[\s\S])/g, (all, code: string) => {
    if (/^[0-7]+$/.test(code)) return String.fromCharCode(Number.parseInt(code, 8));
    return ({ n: "\n", t: "\t", r: "\r", "\\": "\\", a: "\x07", b: "\b", f: "\f", v: "\v" } as Record<string, string>)[code] ?? all;
  });

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const two = (n: number) => String(n).padStart(2, "0");

function timeField(iso: string, field: string): string {
  const d = new Date(iso);
  const clock = `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}`;
  const day = `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}`;
  if (field === "") {
    const month = d.toUTCString().slice(8, 11);
    return `${WEEKDAYS[d.getUTCDay()]} ${month} ${String(d.getUTCDate()).padStart(2)} ${clock} ${d.getUTCFullYear()}`;
  }
  const values: Record<string, string> = {
    "@": String(d.getTime() / 1000),
    Y: String(d.getUTCFullYear()),
    m: two(d.getUTCMonth() + 1),
    d: two(d.getUTCDate()),
    H: two(d.getUTCHours()),
    M: two(d.getUTCMinutes()),
    S: two(d.getUTCSeconds()),
    T: clock,
    F: day,
  };
  return values[field] ?? "";
}

async function format(call: Invocation, state: State, template: string, node: Node): Promise<string> {
  const { label, stat, start } = node;
  const directive = /%(?:(%)|([-+ #0]*)(\d*)(?:\.(\d+))?([ACT][\s\S]|[fhpPsdmMyYltcak]))/g;
  let out = "";
  let at = 0;
  for (const found of template.matchAll(directive)) {
    out += escapes(template.slice(at, found.index));
    at = found.index + found[0].length;
    const [, percent, flags = "", width = "", precision, key = ""] = found;
    if (percent) {
      out += "%";
      continue;
    }
    let value = "";
    const slash = label.lastIndexOf("/");
    if (key === "f") value = node.name;
    else if (key === "h") value = slash > 0 ? label.slice(0, slash) : slash === 0 ? "" : ".";
    else if (key === "p") value = label;
    else if (key === "P") value = node.depth === 0 ? "" : label.slice(childLabel(start, "").length);
    else if (key === "s") value = String(stat.size);
    else if (key === "k") value = String(Math.ceil(stat.size / 1024));
    else if (key === "d") value = String(node.depth);
    else if (key === "m") value = mode(stat).toString(8);
    else if (key === "M") value = permText(stat);
    else if (key === "y" || key === "Y") value = stat.kind === "dir" ? "d" : stat.kind === "symlink" ? "l" : "f";
    else if (key === "l") value = (await shownLink(call, state, node)) ?? "";
    else if (key === "t" || key === "a") value = timeField(stat.mtime, "");
    else if (key === "c") value = timeField(stat.ctime, "");
    else value = timeField(key[0] === "C" ? stat.ctime : stat.mtime, key[1]!);
    if (precision !== undefined) value = value.slice(0, Number(precision));
    out += flags.includes("-") ? value.padEnd(Number(width)) : value.padStart(Number(width), flags.includes("0") ? "0" : " ");
  }
  return out + escapes(template.slice(at));
}

const readlink = (call: Invocation, path: CfsPath) =>
  call.fs.at(path, async (ops, inner) => {
    if (!ops.readlink) throw new VfsError("ENOTSUP", inner);
    return `/${path.drive}${await ops.readlink(inner)}`;
  });

/** 출력에 넣을 링크 대상. 읽지 못해도 항목은 보여야 하므로 undefined 로 돌린다. */
async function shownLink(call: Invocation, state: State, { stat, path, label }: Node): Promise<string | undefined> {
  if (stat.kind !== "symlink") return undefined;
  try {
    const target = await call.fs.at(path, linkTarget);
    return target === undefined ? undefined : `/${path.drive}${target}`;
  } catch (error) {
    if (!isVfsError(error)) throw error;
    call.report(error, label);
    state.status ||= 1;
    return undefined;
  }
}

/** execdir 가 도는 폴더와 `{}` 자리에 넣는 이름. */
function inDirectory(node: Node): { cwd?: CfsPath; name: string } {
  if (node.path.segments.length === 0) return { name: node.label };
  return { cwd: { ...node.path, segments: node.path.segments.slice(0, -1), trailingSlash: false }, name: `./${node.path.segments.at(-1)}` };
}

async function runCommand(call: Invocation, state: State, argv: string[], cwd?: CfsPath, stdin?: Input): Promise<number> {
  if (++state.execs > MAX_EXEC) throw bad(`too many commands (limit ${MAX_EXEC})`);
  const status = await call.run(argv, { ...(cwd ? { cwd } : {}), ...(stdin ? { stdin } : {}) });
  if (status === 127) state.status = 127;
  return status;
}

async function parse(call: Invocation, argv: readonly string[], state: State, json: boolean): Promise<Program> {
  let at = 0;
  while (argv[at] === "-P") at++;
  if (argv[at] === "-H" || argv[at] === "-L") throw bad(`following symbolic links (${argv[at]}) is not supported`);
  const starts: string[] = [];
  while (at < argv.length && !/^(-.|!$|\($|\)$|,$)/.test(argv[at]!)) starts.push(argv[at++]!);

  const program: Program = {
    test: () => true,
    starts: starts.length > 0 ? starts : ["."],
    minDepth: 0,
    maxDepth: Infinity,
    depthFirst: false,
    batches: [],
    sinks: new Map(),
    ...(json ? { found: [] } : {}),
  };
  const now = Date.now();
  let acts = false;
  let deletes = false;
  let prunes = false;
  let regexType = "emacs";
  let negations = 0;
  let replies: string[] | undefined;

  const peek = () => argv[at];
  const take = (predicate: string) => {
    const value = argv[at];
    if (value === undefined) throw bad(`missing argument to '${predicate}'`);
    at++;
    return value;
  };

  const emit = (sink: Sink, text: string | Uint8Array) => {
    const data = typeof text === "string" ? bytes(text) : text;
    if (sink.path === "stdout") call.stdout.write(data);
    else if (sink.path === "stderr") call.stderr.write(data);
    else sink.chunks.push(data);
  };
  const stdout: Sink = { path: "stdout", chunks: [] };

  /** `-fprint` 의 대상. GNU 처럼 순회 전에 만들어 비운다. */
  const file = async (name: string): Promise<Sink> => {
    if (name === "/dev/stdout") return stdout;
    if (name === "/dev/stderr") return { path: "stderr", chunks: [] };
    const path = call.resolve(name);
    const key = formatPath(path);
    let sink = program.sinks.get(key);
    if (!sink) {
      await call.fs.write(path, new Uint8Array());
      sink = { path, chunks: [] };
      program.sinks.set(key, sink);
    }
    return sink;
  };

  const printer = (sink: Sink, end: string): Test => {
    acts = true;
    return (node) => {
      if (program.found && sink === stdout) program.found.push(node);
      else emit(sink, `${node.label}${end}`);
      return true;
    };
  };

  const noJson = (predicate: string) => {
    if (json) throw bad(`--json cannot be combined with ${predicate}`);
  };

  const formatted = (predicate: string, sink: Sink, template: string): Test => {
    noJson(predicate);
    acts = true;
    return async (node) => {
      emit(sink, await format(call, state, template, node));
      return true;
    };
  };

  const lister = (predicate: string, sink: Sink): Test => {
    noJson(predicate);
    acts = true;
    return async (node) => {
      const { stat } = node;
      const target = await shownLink(call, state, node);
      const link = target === undefined ? "" : ` -> ${target}`;
      const columns = [
        String(inode(stat)).padStart(10),
        String(Math.ceil(stat.size / 1024)).padStart(6),
        permText(stat),
        "  1 cfs      cfs     ",
        String(stat.size).padStart(8),
        lsDate(stat.mtime),
        `${node.label}${link}`,
      ];
      emit(sink, `${columns.join(" ")}\n`);
      return true;
    };
  };

  const command = (predicate: string): Test => {
    noJson(predicate);
    acts = true;
    const ask = predicate === "-ok" || predicate === "-okdir";
    const local = predicate === "-execdir" || predicate === "-okdir";
    const words: string[] = [];
    let batch = false;
    for (;;) {
      const word = take(predicate);
      if (word === ";") break;
      if (word === "+" && !ask && words.at(-1) === "{}") {
        batch = true;
        break;
      }
      words.push(word);
    }
    if (words.length === 0) throw bad(`missing argument to '${predicate}'`);

    if (batch) {
      if (words.filter((w) => w === "{}").length !== 1) throw bad(`only one instance of {} is supported with ${predicate} ... +`);
      const pending: Batch = { command: words.slice(0, -1), groups: new Map() };
      program.batches.push(pending);
      return (node) => {
        const { cwd, name } = local ? inDirectory(node) : { cwd: undefined, name: node.label };
        const key = cwd ? formatPath(cwd) : "";
        let group = pending.groups.get(key);
        if (!group) pending.groups.set(key, (group = { cwd, names: [] }));
        group.names.push(name);
        return true;
      };
    }

    return async (node) => {
      const { cwd, name } = local ? inDirectory(node) : { cwd: undefined, name: node.label };
      const argv = words.map((w) => w.replaceAll("{}", () => name));
      if (ask) {
        // 답은 표준 입력에서 한 줄씩 읽는다. 더 없으면 거절이다.
        replies ??= new TextDecoder().decode(call.stdin.read()).split("\n");
        call.stderr.write(`< ${argv[0]} ... ${node.label} > ? `);
        if (!/^\s*y/i.test(replies.shift() ?? "")) return false;
      }
      return (await runCommand(call, state, argv, cwd, ask ? new Input() : undefined)) === 0;
    };
  };

  const newer = async (predicate: string, x: string, y: string): Promise<Test> => {
    if (!"mc".includes(x) || !"mct".includes(y)) throw bad(`'${predicate}' is not supported (access and birth times are not available)`);
    const value = take(predicate);
    let limit: number;
    if (y === "t") limit = parseTime(value, now);
    else {
      const stat = await call.fs.stat(call.resolve(value));
      limit = Date.parse(y === "m" ? stat.mtime : stat.ctime);
    }
    return ({ stat }) => Date.parse(x === "m" ? stat.mtime : stat.ctime) > limit;
  };

  const depthValue = (predicate: string) => {
    const value = take(predicate);
    if (!/^\d+$/.test(value)) throw bad(`invalid argument '${value}' to '${predicate}'`);
    return Number(value);
  };

  const primary = async (): Promise<Test> => {
    const word = take("expression");
    switch (word) {
      case "(": {
        if (peek() === ")") throw bad("invalid expression; empty parentheses are not allowed");
        const inner = await comma();
        if (argv[at++] !== ")") throw bad("missing closing ')'");
        return inner;
      }
      case "-name":
      case "-iname": {
        const match = glob(take(word), word === "-iname");
        return (node) => match(node.name);
      }
      case "-path":
      case "-ipath":
      case "-wholename":
      case "-iwholename": {
        const match = glob(take(word), word.startsWith("-i"));
        return (node) => match(node.label);
      }
      case "-lname":
      case "-ilname": {
        const match = glob(take(word), word === "-ilname");
        return async (node) => node.stat.kind === "symlink" && match(await readlink(call, node.path));
      }
      case "-regextype": {
        regexType = take(word);
        if (!["emacs", "findutils-default", "posix-extended", "egrep", "posix-egrep"].includes(regexType)) {
          throw bad(`unsupported regular expression type '${regexType}'`);
        }
        return () => true;
      }
      case "-regex":
      case "-iregex": {
        const source = take(word);
        const converted = regexType === "emacs" || regexType === "findutils-default" ? emacs(source) : source;
        const regexp = compile(`^(?:${converted})$`, word === "-iregex" ? "is" : "s");
        return (node) => regexp.test(node.label);
      }
      case "-type":
      case "-xtype": {
        const value = take(word);
        if (!/^[bcdpflsD](,[bcdpflsD])*$/.test(value)) throw bad(`Unknown argument to ${word}: ${value}`);
        const types = value.split(",");
        return ({ stat }) => types.includes(stat.kind === "dir" ? "d" : stat.kind === "symlink" ? "l" : "f");
      }
      case "-empty":
        return async ({ stat, path }) => {
          if (stat.kind === "dir") return (await call.fs.readdir(path)).length === 0;
          // 네이티브 문서는 크기가 0 으로 오지만 빈 문서가 아니다. `-empty -delete` 가 지우면 안 된다.
          return stat.kind === "file" && stat.size === 0;
        };
      case "-mtime":
      case "-ctime": {
        const match = numeric(take(word), word);
        const field = word === "-mtime" ? "mtime" : "ctime";
        return ({ stat }) => match(Math.floor((now - Date.parse(stat[field])) / DAY));
      }
      case "-mmin":
      case "-cmin": {
        const value = take(word);
        const match = numeric(value, word);
        const field = word === "-mmin" ? "mtime" : "ctime";
        // `n` 은 올림한 분으로, `+n` `-n` 은 실제 나이로 비교한다.
        const exact = /^\d/.test(value);
        return ({ stat }) => {
          const minutes = (now - Date.parse(stat[field])) / 60_000;
          return match(exact ? Math.ceil(minutes) : minutes);
        };
      }
      case "-newer":
        return newer(word, "m", "m");
      case "-cnewer":
        return newer(word, "c", "m");
      case "-size": {
        const value = take(word);
        const found = /^([+-]?\d+)([bcwkMG])?$/.exec(value);
        if (!found) throw bad(`invalid argument '${value}' to '-size'`);
        const unit = { b: 512, c: 1, w: 2, k: 1024, M: 1024 ** 2, G: 1024 ** 3 }[(found[2] ?? "b") as "b"];
        const match = numeric(found[1]!, word);
        return ({ stat }) => match(Math.ceil(stat.size / unit));
      }
      case "-perm": {
        const value = take(word);
        const found = /^([-/]?)([0-7]{1,4})$/.exec(value);
        if (!found) throw bad(`invalid mode '${value}' (only octal modes are supported)`);
        const wanted = Number.parseInt(found[2]!, 8);
        if (found[1] === "-") return ({ stat }) => (mode(stat) & wanted) === wanted;
        if (found[1] === "/") return ({ stat }) => wanted === 0 || (mode(stat) & wanted) !== 0;
        return ({ stat }) => mode(stat) === wanted;
      }
      case "-readable":
        return () => true;
      case "-writable":
        return ({ stat }) => !stat.readOnly;
      case "-executable":
        return ({ stat }) => stat.kind === "dir";
      case "-true":
      case "-xdev":
      case "-mount":
      case "-noleaf":
        return () => true;
      case "-false":
        return () => false;
      case "-maxdepth":
        program.maxDepth = depthValue(word);
        return () => true;
      case "-mindepth":
        program.minDepth = depthValue(word);
        return () => true;
      case "-depth":
        program.depthFirst = true;
        return () => true;
      case "-prune":
        prunes = true;
        return () => {
          state.prune = true;
          return true;
        };
      case "-quit":
        return () => {
          state.quit = true;
          return true;
        };
      case "-print":
        return printer(stdout, "\n");
      case "-print0":
        noJson(word);
        return printer(stdout, "\0");
      case "-fprint":
      case "-fprint0":
        noJson(word);
        return printer(await file(take(word)), word === "-fprint" ? "\n" : "\0");
      case "-printf":
        return formatted(word, stdout, take(word));
      case "-fprintf": {
        const sink = await file(take(word));
        return formatted(word, sink, take(word));
      }
      case "-ls":
        return lister(word, stdout);
      case "-fls":
        return lister(word, await file(take(word)));
      case "-exec":
      case "-execdir":
      case "-ok":
      case "-okdir":
        return command(word);
      case "-delete":
        noJson(word);
        if (negations > 0) throw bad("refusing to evaluate '-delete' under negation");
        acts = true;
        deletes = true;
        program.depthFirst = true;
        return async ({ stat, path, label }) => {
          // GNU 처럼 `.` 자신은 지우지 않는다.
          if (label === "." || label === "./") return true;
          try {
            if (stat.kind === "dir") await call.fs.rmdir(path);
            else await call.fs.unlink(path);
            return true;
          } catch (error) {
            if (!isVfsError(error)) throw error;
            call.report(error, label);
            state.status ||= 1;
            return false;
          }
        };
      default: {
        const found = /^-newer([aBcm])([aBcmt])$/.exec(word);
        if (found) return newer(word, found[1]!, found[2]!);
        throw bad(word.startsWith("-") ? `unknown predicate '${word}'` : `paths must precede expression: '${word}'`);
      }
    }
  };

  const negation = async (): Promise<Test> => {
    if (peek() !== "!" && peek() !== "-not") return primary();
    at++;
    if (peek() === undefined) throw bad("expected an expression after '!'");
    negations++;
    const inner = await negation();
    negations--;
    return async (node) => !(await inner(node));
  };

  const conjunction = async (): Promise<Test> => {
    let left = await negation();
    while (peek() !== undefined && !["-o", "-or", ")", ","].includes(peek()!)) {
      if (peek() === "-a" || peek() === "-and") {
        at++;
        if (peek() === undefined) throw bad("expected an expression after '-a'");
      }
      const [a, b] = [left, await negation()];
      left = async (node) => (await a(node)) && !state.quit && (await b(node));
    }
    return left;
  };

  const disjunction = async (): Promise<Test> => {
    let left = await conjunction();
    while (peek() === "-o" || peek() === "-or") {
      at++;
      if (peek() === undefined) throw bad("expected an expression after '-o'");
      const [a, b] = [left, await conjunction()];
      left = async (node) => (await a(node)) || (!state.quit && (await b(node)));
    }
    return left;
  };

  const comma = async (): Promise<Test> => {
    let left = await disjunction();
    while (peek() === ",") {
      at++;
      if (peek() === undefined) throw bad("expected an expression after ','");
      const [a, b] = [left, await disjunction()];
      left = async (node) => {
        await a(node);
        return !state.quit && (await b(node));
      };
    }
    return left;
  };

  const expression = at < argv.length ? await comma() : undefined;
  if (at < argv.length) throw bad(argv[at] === ")" ? "unexpected ')'" : "invalid expression");
  if (deletes && prunes) throw bad("-delete turns on -depth, which makes -prune do nothing");

  const test = expression ?? (() => true);
  if (acts) program.test = test;
  else {
    const print = printer(stdout, "\n");
    program.test = async (node) => (await test(node)) && !state.quit && (await print(node));
  }
  return program;
}

export async function find(call: Invocation): Promise<number> {
  const argv = call.args.filter((a) => a !== "--json");
  const json = argv.length !== call.args.length;
  const state: State = { prune: false, quit: false, status: 0, execs: 0 };
  let program: Program;
  try {
    program = await parse(call, argv, state, json);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    // GNU find 는 식이 틀리면 1 로 끝난다.
    call.stderr.write(`find: ${error.message}\n`);
    return 1;
  }

  const fail = (error: unknown, label: string) => {
    call.report(error, label);
    state.status ||= 1;
  };

  const evaluate = async (node: Node) => {
    if (node.depth < program.minDepth) return;
    try {
      await program.test(node);
    } catch (error) {
      if (!isVfsError(error)) throw error;
      fail(error, node.label);
    }
  };

  // `-delete`, `-exec` 는 탐색 중에 드라이브를 바꿀 수 있고, `-prune` 한 폴더는 읽지 않아야 한다.
  const changes = argv.some((a) => /^-(delete|exec|execdir|ok|okdir|prune|quit)$/.test(a));
  const folders = changes ? undefined : listing(call);

  const children = async (node: Node): Promise<Entry[]> => {
    try {
      const entries = await (folders ? folders.take(node.path) : list(call, node.path));
      // 가상 루트의 항목은 드라이브라서 경로를 다시 만든다.
      if (node.path.drive !== null) return entries;
      return entries.map((e) => ({ ...e, path: call.resolve(`/${e.name}`) }));
    } catch (error) {
      fail(error, node.label);
      return [];
    }
  };

  const visit = async (node: Node): Promise<void> => {
    if (state.quit) return;
    let descend = node.stat.kind === "dir" && node.depth < program.maxDepth;
    if (!program.depthFirst) {
      state.prune = false;
      await evaluate(node);
      if (state.prune) descend = false;
    }
    if (descend && !state.quit) {
      const entries = await children(node);
      if (node.path.drive !== null && node.depth + 1 < program.maxDepth) {
        folders?.ahead(entries.filter((e) => e.stat.kind === "dir").map((e) => e.path));
      }
      for (const entry of entries) {
        const label = childLabel(node.label, entry.name);
        await visit({ ...entry, label, depth: node.depth + 1, start: node.start });
        if (state.quit) break;
      }
    }
    if (program.depthFirst && !state.quit) await evaluate(node);
  };

  for (const start of program.starts) {
    if (state.quit) break;
    let node: Node;
    try {
      let path = call.resolve(start);
      let stat = await call.fs.stat(path);
      // 끝에 `/` 를 적은 바로가기는 대상을 본다(POSIX).
      if (start.length > 1 && start.endsWith("/")) ({ path, stat } = await canonical(call, path));
      const name = start.replace(/(?<=.)\/+$/, "").split("/").pop() || start;
      node = { path, stat, label: start, name, depth: 0, start };
    } catch (error) {
      if (!isVfsError(error)) throw error;
      fail(error, start);
      continue;
    }
    await visit(node);
  }

  for (const batch of program.batches) {
    for (const { cwd, names } of batch.groups.values()) {
      if ((await runCommand(call, state, [...batch.command, ...names], cwd)) !== 0) state.status ||= 1;
    }
  }
  for (const sink of program.sinks.values()) {
    if (sink.chunks.length > 0) await call.fs.write(sink.path as CfsPath, concat(sink.chunks));
  }
  if (program.found) writeJson(call, program.found.map((node) => entryJson(node.path, node.stat)));
  return state.status;
}
