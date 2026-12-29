// 내용 찾기: grep, egrep, fgrep, findstr, cmd find, Select-String.

import type { PsObject } from "../shell/objects.js";
import { UsageError, type CommandRegistry, type Invocation } from "../shell/registry.js";
import { formatPath } from "../vfs/path.js";
import {
  count,
  dropColor,
  hasWildcard,
  JSON_OPTION,
  nameMatcher,
  operands,
  PATH_OPTIONS,
  pathArgs,
  pipedPaths,
  rewritten,
  splitPattern,
  textLines,
  walk,
  writeJson,
} from "./common.js";

const CLASSES: Record<string, string> = {
  alnum: "\\p{L}\\p{N}",
  alpha: "\\p{L}",
  digit: "0-9",
  lower: "\\p{Ll}",
  upper: "\\p{Lu}",
  space: "\\s",
  blank: " \\t",
  punct: "\\p{P}\\p{S}",
  xdigit: "0-9A-Fa-f",
  word: "\\p{L}\\p{N}_",
};

const literal = (c: string) => c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** `[...]` 는 POSIX 규칙(안의 `\` 는 글자)으로 읽는다. */
function bracket(source: string, start: number, escapes: boolean): { text: string; end: number } | undefined {
  let i = start + 1;
  let text = "[";
  if (source[i] === "^") {
    text += "^";
    i++;
  }
  for (let first = true; i < source.length; first = false) {
    const c = source[i]!;
    if (c === "]" && !first) return { text: `${text}]`, end: i };
    const named = /^\[:([a-z]+):\]/.exec(source.slice(i));
    if (named && CLASSES[named[1]!]) {
      text += CLASSES[named[1]!];
      i += named[0].length;
      continue;
    }
    if (c === "\\" && escapes && i + 1 < source.length) {
      text += literal(source[i + 1]!);
      i += 2;
      continue;
    }
    text += c === "\\" || c === "]" || c === "[" ? `\\${c}` : c;
    i++;
  }
  return undefined;
}

type Flavor = "basic" | "extended" | "findstr" | "fixed";

/** 찾는 문법을 JavaScript 정규식 원문으로 바꾼다. */
export function regexSource(pattern: string, flavor: Flavor): string {
  if (flavor === "fixed") return literal(pattern);
  // 글자 그대로일 때 특별한 문자. basic 은 `\` 를 붙여야, extended 는 그냥이 특별하다.
  const grouping = "(){}|+?";
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    const atStart = out === "" || out.endsWith("(") || out.endsWith("|");
    if (c === "\\" && i + 1 < pattern.length) {
      const next = pattern[++i]!;
      if (next === "<" || next === ">") out += "\\b";
      else if (flavor === "basic" && grouping.includes(next)) out += next;
      else if (flavor !== "findstr" && /[wWsSbBdD1-9]/.test(next)) out += `\\${next}`;
      else out += literal(next);
    } else if (c === "[") {
      const found = bracket(pattern, i, flavor === "findstr");
      if (found) {
        out += found.text;
        i = found.end;
      } else if (flavor === "extended") throw new UsageError("Unmatched [");
      else out += "\\[";
    } else if (c === "." || (c === "*" && !atStart)) out += c;
    else if (c === "^" && (flavor === "extended" || atStart)) out += c;
    else if (c === "$" && (flavor === "extended" || i === pattern.length - 1 || pattern.startsWith("\\)", i + 1))) out += c;
    else if (flavor === "extended" && grouping.includes(c)) out += c;
    else out += literal(c);
  }
  return out;
}

export function compile(source: string, flags: string): RegExp {
  try {
    return new RegExp(source, flags);
  } catch {
    throw new UsageError(`invalid regular expression: '${source}'`);
  }
}

const isBinary = (data: Uint8Array) => data.subarray(0, 8000).includes(0);

async function grep(call: Invocation): Promise<number> {
  const json = call.has("json");
  const args = [...call.args];
  const patterns = call.values("pattern").flatMap((p) => p.split("\n"));
  for (const file of call.values("file")) patterns.push(...textLines(await call.fs.read(call.resolve(file))));
  if (!call.has("pattern") && !call.has("file")) {
    const first = args.shift();
    if (first === undefined) throw new UsageError("usage: grep [OPTION]... PATTERNS [FILE]...");
    patterns.push(...first.split("\n"));
  }

  const flavor: Flavor = call.has("fixed") || call.name === "fgrep" ? "fixed" : call.has("extended") || call.has("perl") || call.name === "egrep" ? "extended" : "basic";
  let source = patterns.map((p) => (call.has("perl") ? p : regexSource(p, flavor))).map((p) => `(?:${p})`).join("|");
  if (call.has("word")) source = `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`;
  if (call.has("line")) source = `^(?:${source})$`;
  // 패턴이 하나도 없으면(`-f` 빈 파일) 아무것도 안 맞는다.
  if (patterns.length === 0) source = "(?!)";
  const regexp = compile(source, call.has("ignore") ? "giu" : "gu");
  const matches = (line: string) => {
    regexp.lastIndex = 0;
    const hit = regexp.test(line);
    // `-o` 의 matchAll 은 lastIndex 부터 본다.
    regexp.lastIndex = 0;
    return hit !== call.has("invert");
  };

  const num = (key: string) => (call.value(key) === undefined ? undefined : count(call.value(key)!, "context length"));
  const before = num("before") ?? num("context") ?? 0;
  const after = num("after") ?? num("context") ?? 0;
  const max = num("max") ?? Infinity;
  const recursive = call.has("recursive");
  const include = call.values("include").map(nameMatcher);
  const exclude = call.values("exclude").map(nameMatcher);
  const excludeDir = call.values("excludedir").map(nameMatcher);

  let selected = false;
  let failed = false;
  let grouped = false;
  const found: unknown[] = [];
  const report = (error: unknown, label: string) => {
    failed = true;
    if (!call.has("messages")) call.report(error, label);
  };

  /** true 면 더 볼 필요가 없다(`-q`). */
  const search = (data: Uint8Array, label: string, titled: boolean): boolean => {
    const lines = textLines(data);
    const hits: number[] = [];
    for (let i = 0; i < lines.length && hits.length < max; i++) if (matches(lines[i]!)) hits.push(i);
    if (hits.length > 0) selected = true;
    if (call.has("quiet")) return hits.length > 0;
    if (call.has("list") || call.has("without")) {
      if ((hits.length > 0) === call.has("list")) {
        if (json) found.push({ path: label });
        else call.stdout.write(`${label}\n`);
      }
      // `-L` 의 종료 값은 이름을 냈는지를 따른다.
      if (call.has("without")) selected ||= hits.length === 0;
      return false;
    }
    const prefix = (separator: string) => (titled ? `${label}${separator}` : "");
    if (call.has("count")) {
      if (json) found.push({ path: label, count: hits.length });
      else call.stdout.write(`${prefix(":")}${hits.length}\n`);
      return false;
    }
    if (hits.length === 0) return false;
    if (isBinary(data)) {
      call.stderr.write(`grep: ${label}: binary file matches\n`);
      return false;
    }
    const hit = new Set(hits);
    let printed = -1;
    for (const at of hits) {
      const start = Math.max(printed + 1, at - before);
      if ((before || after) && grouped && (printed < 0 || start > printed + 1) && !json) call.stdout.write("--\n");
      for (let i = start; i <= Math.min(lines.length - 1, at + after); i++) {
        const separator = hit.has(i) ? ":" : "-";
        const number = call.has("number") ? `${i + 1}${separator}` : "";
        const line = lines[i]!;
        const parts = call.has("only") && !call.has("invert") ? [...line.matchAll(regexp)].map((m) => m[0]).filter(Boolean) : [line];
        if (call.has("only") && (call.has("invert") || !hit.has(i))) continue;
        if (json) found.push({ path: label, line: i + 1, text: line, match: hit.has(i) });
        else for (const part of parts) call.stdout.write(`${prefix(separator)}${number}${part}\n`);
        printed = i;
        grouped = true;
      }
    }
    return false;
  };

  const operandList = await operands(call, args);
  const targets = operandList.length > 0 ? operandList : recursive ? ["."] : ["-"];
  const several = targets.length > 1;
  const titled = (inTree: boolean) => call.has("filename") || (!call.has("nofilename") && (several || inTree));
  const wanted = (name: string) => (include.length === 0 || include.some((m) => m(name))) && !exclude.some((m) => m(name));

  outer: for (const target of targets) {
    try {
      if (target === "-") {
        if (search(call.stdin.read(), "(standard input)", titled(false))) break;
        continue;
      }
      const path = call.resolve(target);
      const stat = await call.fs.stat(path);
      if (stat.kind !== "dir") {
        if (wanted(stat.name) && search(await call.fs.read(path), target, titled(false))) break;
        continue;
      }
      if (!recursive) {
        if (!call.has("messages")) call.stderr.write(`grep: ${target}: Is a directory\n`);
        failed = true;
        continue;
      }
      const options = {
        filter: (e: { name: string; stat: { kind: string } }) => e.stat.kind !== "dir" || !excludeDir.some((m) => m(e.name)),
        onError: report,
        ahead: true,
      };
      for await (const e of walk(call, path, target, options)) {
        // `-r` 은 바로가기를 따라가지 않는다.
        if (e.stat.kind === "dir" || e.stat.kind === "symlink" || !wanted(e.name)) continue;
        const label = operandList.length === 0 ? e.label.slice(2) : e.label;
        try {
          if (search(await call.fs.read(e.path), label, titled(true))) break outer;
        } catch (error) {
          report(error, label);
        }
      }
    } catch (error) {
      report(error, target);
    }
  }
  if (json) writeJson(call, found);
  if (call.has("quiet") && selected) return 0;
  return failed ? 2 : selected ? 0 : 1;
}

/** cmd 의 파일 인자. 패턴이 마지막 마디면 `/s` 로 아래 폴더까지 맞춘다. */
async function cmdFiles(call: Invocation, args: readonly string[], recursive: boolean, onError: (e: unknown, label: string) => void) {
  const out: string[] = [];
  for (const arg of args) {
    if (!recursive) {
      out.push(...(await call.glob(arg)));
      continue;
    }
    const { dir, pattern } = splitPattern(arg);
    const at = pattern === undefined ? Math.max(arg.lastIndexOf("\\"), arg.lastIndexOf("/")) : -1;
    const base = pattern === undefined ? (at < 0 ? "." : arg.slice(0, at + 1)) : dir;
    const matches = nameMatcher(pattern ?? arg.slice(at + 1));
    for (const start of hasWildcard(base) ? await call.glob(base) : [base]) {
      const root = call.resolve(start);
      for await (const e of walk(call, root, formatPath(root), { onError, ahead: true })) {
        if (e.stat.kind !== "dir" && matches(e.name)) out.push(formatPath(e.path, "cmd"));
      }
    }
  }
  return out;
}

async function findstr(call: Invocation): Promise<number> {
  const args = [...call.args];
  const exact = call.values("string");
  const strings = exact.length > 0 ? exact : (args.shift() ?? "").split(" ").filter(Boolean);
  if (strings.length === 0) throw new UsageError("FINDSTR: Bad command line");
  const flavor: Flavor = call.has("literal") || (exact.length > 0 && !call.has("regex")) ? "fixed" : "findstr";
  let source = strings.map((s) => `(?:${regexSource(s, flavor)})`).join("|");
  if (call.has("begin")) source = `^(?:${source})`;
  if (call.has("end")) source = `(?:${source})$`;
  if (call.has("exact")) source = `^(?:${source})$`;
  const regexp = compile(source, call.has("ignore") ? "iu" : "u");

  let status = 1;
  let failed = false;
  const onError = (error: unknown, label: string) => {
    failed = true;
    call.report(error, label);
  };
  const run = (data: Uint8Array, name: string | undefined) => {
    for (const [i, line] of textLines(data).entries()) {
      if (regexp.test(line) === call.has("invert")) continue;
      status = 0;
      if (call.has("names")) {
        call.stdout.write(`${name ?? ""}\n`);
        return;
      }
      call.stdout.write(`${name === undefined ? "" : `${name}:`}${call.has("number") ? `${i + 1}:` : ""}${line}\n`);
    }
  };
  if (args.length === 0) {
    run(call.stdin.read(), undefined);
    return status;
  }
  const recursive = call.has("recurse");
  const files = await cmdFiles(call, args, recursive, onError);
  const titled = recursive || files.length > 1 || call.has("names");
  for (const file of files) {
    try {
      run(await call.fs.read(call.resolve(file)), titled ? file : undefined);
    } catch (error) {
      // findstr 는 못 여는 파일을 한 줄로 알리고 이어간다.
      call.stderr.write(`FINDSTR: Cannot open ${file}\n`);
      call.report(error, file);
      failed = true;
    }
  }
  return failed ? 2 : status;
}

/** cmd `find /c /v /n /i "글자" 파일...` */
async function cmdFind(call: Invocation): Promise<number> {
  const args = [...call.args];
  const needle = args.shift();
  if (needle === undefined) throw new UsageError("FIND: Parameter format not correct");
  const fold = call.has("ignore") ? (s: string) => s.toLowerCase() : (s: string) => s;
  let status = 1;
  let failed = false;
  const run = (data: Uint8Array, name: string | undefined) => {
    const hits = textLines(data)
      .map((line, i) => ({ line, number: i + 1 }))
      // 빈 문자열은 어느 줄에도 없는 것으로 본다(`find /c /v ""` 가 줄 수다).
      .filter(({ line }) => (needle !== "" && fold(line).includes(fold(needle))) !== call.has("invert"));
    if (hits.length > 0) status = 0;
    const title = name === undefined ? "" : `---------- ${name.toUpperCase()}`;
    if (call.has("count")) {
      call.stdout.write(title === "" ? `${hits.length}\n` : `\n${title}: ${hits.length}\n`);
      return;
    }
    if (title !== "") call.stdout.write(`\n${title}\n`);
    for (const { line, number } of hits) call.stdout.write(`${call.has("number") ? `[${number}]` : ""}${line}\n`);
  };
  if (args.length === 0) run(call.stdin.read(), undefined);
  for (const file of await operands(call, args)) {
    try {
      run(await call.fs.read(call.resolve(file)), file);
    } catch (error) {
      call.report(error, file);
      failed = true;
    }
  }
  return failed ? 2 : status;
}

async function selectString(call: Invocation): Promise<number> {
  const json = call.has("json");
  const positional = [...call.args];
  const patterns = call.has("pattern") ? call.values("pattern") : positional.splice(0, 1);
  if (patterns.length === 0) throw new UsageError("Missing an argument for parameter 'Pattern'.");
  const piped = pipedPaths(call);
  const names = piped ?? (await pathArgs(call, positional));
  const source = patterns.map((p) => `(?:${call.has("simple") ? regexSource(p, "fixed") : p})`).join("|");
  const regexp = compile(source, call.has("case") ? "" : "i");
  const found: PsObject[] = [];
  let matched = false;
  let status = 0;

  const run = (data: Uint8Array, path: string | undefined) => {
    for (const [i, line] of textLines(data).entries()) {
      if (regexp.test(line) === call.has("notmatch")) continue;
      matched = true;
      const properties = {
        LineNumber: i + 1,
        Line: line,
        Filename: path === undefined ? "InputStream" : path.split(/[/\\]/).at(-1)!,
        Path: path ?? "InputStream",
        Pattern: patterns.join(" "),
      };
      found.push({ properties, text: path === undefined ? line : `${path}:${i + 1}:${line}` });
      if (call.has("list")) return;
    }
  };

  if (names.length === 0 && piped === undefined) run(call.stdin.read(), undefined);
  for (const name of names) {
    try {
      const path = call.resolve(name);
      run(await call.fs.read(path), formatPath(path, "powershell"));
    } catch (error) {
      call.report(error, name);
      status = 1;
    }
  }
  if (call.has("quiet")) call.stdout.write(matched ? "True\n" : "False\n");
  else if (json) writeJson(call, found.map((o) => o.properties));
  else for (const object of found) call.stdout.writeObject(object);
  return status;
}

export function registerSearch(registry: CommandRegistry): void {
  const flag = (key: string, ...posix: string[]) => ({ key, posix });
  const valued = (key: string, ...posix: string[]) => ({ key, posix, value: true });
  registry.register(
    rewritten(
      {
        names: { posix: ["grep", "egrep", "fgrep"] },
        options: [
          flag("ignore", "-i", "--ignore-case", "-y"),
          flag("invert", "-v", "--invert-match"),
          flag("number", "-n", "--line-number"),
          flag("count", "-c", "--count"),
          flag("list", "-l", "--files-with-matches"),
          flag("without", "-L", "--files-without-match"),
          flag("nofilename", "-h", "--no-filename"),
          flag("filename", "-H", "--with-filename"),
          flag("recursive", "-r", "-R", "--recursive", "--dereference-recursive"),
          flag("word", "-w", "--word-regexp"),
          flag("line", "-x", "--line-regexp"),
          flag("extended", "-E", "--extended-regexp"),
          flag("fixed", "-F", "--fixed-strings"),
          flag("basic", "-G", "--basic-regexp"),
          flag("perl", "-P", "--perl-regexp"),
          flag("only", "-o", "--only-matching"),
          flag("quiet", "-q", "--quiet", "--silent"),
          flag("messages", "-s", "--no-messages"),
          flag("binary", "-I"),
          valued("pattern", "-e", "--regexp"),
          valued("file", "-f", "--file"),
          valued("max", "-m", "--max-count"),
          valued("after", "-A", "--after-context"),
          valued("before", "-B", "--before-context"),
          valued("context", "-C", "--context"),
          valued("include", "--include"),
          valued("exclude", "--exclude"),
          valued("excludedir", "--exclude-dir"),
          JSON_OPTION,
        ],
        run: grep,
      },
      // `grep -3`. `-m -1` 처럼 옵션의 값이면 그대로 둔다.
      (argv) => dropColor(argv).map((a, i, all) => (/^-\d+$/.test(a) && !/^-[efmABC]$/.test(all[i - 1] ?? "") ? `--context=${a.slice(1)}` : a)),
    ),
  );
  const cmdFlag = (key: string, name: string) => ({ key, cmd: [name] });
  registry.register({
    names: { cmd: ["findstr"] },
    options: [
      cmdFlag("recurse", "/s"),
      cmdFlag("ignore", "/i"),
      cmdFlag("number", "/n"),
      cmdFlag("invert", "/v"),
      cmdFlag("names", "/m"),
      cmdFlag("regex", "/r"),
      cmdFlag("literal", "/l"),
      cmdFlag("exact", "/x"),
      cmdFlag("begin", "/b"),
      cmdFlag("end", "/e"),
      { key: "string", cmd: ["/c"], value: true },
    ],
    noGlob: true,
    run: findstr,
  });
  registry.register({
    names: { cmd: ["find"] },
    options: [cmdFlag("count", "/c"), cmdFlag("invert", "/v"), cmdFlag("number", "/n"), cmdFlag("ignore", "/i")],
    noGlob: true,
    run: cmdFind,
  });
  registry.register({
    names: { powershell: ["Select-String"] },
    options: [
      ...PATH_OPTIONS,
      { key: "pattern", powershell: ["-Pattern"], value: true },
      { key: "simple", powershell: ["-SimpleMatch"] },
      { key: "case", powershell: ["-CaseSensitive"] },
      { key: "notmatch", powershell: ["-NotMatch"] },
      { key: "list", powershell: ["-List"] },
      { key: "quiet", powershell: ["-Quiet"] },
      { key: "all", powershell: ["-AllMatches"] },
      JSON_OPTION,
    ],
    noGlob: true,
    run: selectString,
  });
}
