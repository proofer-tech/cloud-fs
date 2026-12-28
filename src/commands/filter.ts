// 텍스트 필터와 제자리 수정: sort, uniq, cut, tr, sed, patch, xargs, cmd sort. tee 는 `write.ts` 에 있다.
//
// sort, uniq, cut, tr, sed, patch 는 WebAssembly 로 빌드한 GNU 원본이다(`gnu/wasm.ts`).

import { runGnu } from "../gnu/wasm.js";
import { concat, Input } from "../shell/io.js";
import { UsageError, type CommandRegistry, type Invocation } from "../shell/registry.js";
import { count, decoder, encoder, operands, rewritten, sources, textLines } from "./common.js";

/**
 * 옵션과 그 값을 뺀 인자. 드라이브 파일을 미리 읽는 데만 쓰므로 틀려도 결과는 같다.
 * attached 는 값을 붙여서만 쓰는 옵션이다(`sed -i.bak`).
 */
function plain(argv: readonly string[], valued: string, attached = ""): { args: string[]; options: Map<string, string> } {
  const args: string[] = [];
  const options = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      args.push(...argv.slice(i + 1));
      break;
    }
    const long = /^--([^=]+)(?:=(.*))?$/s.exec(arg);
    if (long) options.set(long[1]!, long[2] ?? "");
    else if (arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const flag = arg[j]!;
        if (attached.includes(flag)) break;
        if (!valued.includes(flag)) {
          options.set(flag, "");
          continue;
        }
        options.set(flag, arg.slice(j + 1) || (argv[++i] ?? ""));
        break;
      }
    } else if (arg !== "-") args.push(arg);
  }
  return { args, options };
}

/** coreutils 의 명령 하나. 부른 이름(argv[0])으로 갈린다. valued 는 값을 받는 짧은 옵션이다. */
function coreutil(registry: CommandRegistry, name: string, valued: string, files: boolean): void {
  registry.register({
    names: { posix: [name] },
    raw: true,
    run: (call) =>
      runGnu(call, "coreutils", [name, ...call.argv], {
        preload: files ? plain(call.argv, valued).args : [],
      }),
  });
}

async function sed(call: Invocation): Promise<number> {
  const { args, options } = plain(call.argv, "efl", "i");
  const scripted = ["e", "f", "expression", "file"].some((key) => options.has(key));
  return runGnu(call, "sed", ["sed", ...call.argv], { preload: scripted ? args : args.slice(1) });
}

/** diff 머리글에 적힌 파일들. `-p` 만큼 앞 폴더를 뗀다. */
function patchTargets(diff: string, strip: string | undefined): string[] {
  const names = [...diff.matchAll(/^(?:---|\+\+\+) ([^\t\r\n]+)/gm)].map((m) => m[1]!.trimEnd()).filter((n) => n !== "/dev/null");
  return names.map((name) => {
    const parts = name.split("/");
    return (strip === undefined ? parts.slice(-1) : parts.slice(Number(strip) || 0)).join("/");
  }).filter((n) => n !== "");
}

async function patch(call: Invocation): Promise<number> {
  const { args, options } = plain(call.argv, "BDFVYdgioprxz");
  const input = options.get("i") ?? options.get("input") ?? args[1];
  const strip = options.get("p") ?? options.get("strip");
  const preload = [...args];
  let stdin: Uint8Array | undefined;
  // 폴더를 옮기면(`-d`) 이름이 그 아래를 가리킨다. 돌면서 하나씩 읽게 둔다.
  if (options.has("d") || options.has("directory")) preload.length = 0;
  else if (input === undefined || input === "-") {
    stdin = call.stdin.read();
    if (args.length === 0) preload.push(...patchTargets(decoder.decode(stdin), strip));
  } else preload.push(input);
  return runGnu(call, "patch", ["patch", ...call.argv], { preload, stdin });
}

// xargs

/** 한 번의 xargs 가 부를 수 있는 명령 수. */
const MAX_RUNS = 100_000;

interface XargsOptions {
  null: boolean;
  delimiter?: string;
  file?: string;
  eof?: string;
  replace?: string;
  lines?: number;
  args?: number;
  chars: number;
  noRunIfEmpty: boolean;
  trace: boolean;
  exit: boolean;
}

const LONG: Record<string, string> = {
  null: "0",
  delimiter: "d",
  "arg-file": "a",
  eof: "e",
  replace: "i",
  "max-lines": "l",
  "max-args": "n",
  "max-procs": "P",
  "max-chars": "s",
  "no-run-if-empty": "r",
  verbose: "t",
  exit: "x",
  interactive: "p",
  "open-tty": "o",
};

/** 첫 명령 이름 앞까지만 옵션이다. */
function xargsOptions(argv: readonly string[]): { options: XargsOptions; command: string[] } {
  const options: XargsOptions = { null: false, chars: 128 * 1024, noRunIfEmpty: false, trace: false, exit: false };
  const positive = (value: string, flag: string) => {
    const n = count(value, `number for -${flag} option`);
    if (n < 1) throw new UsageError(`value ${n} for -${flag} option should be >= 1`);
    return n;
  };
  const set = (flag: string, value: string) => {
    if (flag === "0") options.null = true;
    else if (flag === "d") options.delimiter = delimiter(value);
    else if (flag === "a") options.file = value;
    else if (flag === "E" || flag === "e") options.eof = value || undefined;
    else if (flag === "I" || flag === "i") {
      options.replace = value || "{}";
      options.lines = options.args = undefined;
    } else if (flag === "L" || flag === "l") {
      options.lines = positive(value || "1", flag);
      options.args = options.replace = undefined;
    } else if (flag === "n") {
      options.args = positive(value, flag);
      // GNU 처럼 `-I {} -n 1` 은 `-I` 를 그대로 둔다.
      if (options.replace !== undefined && options.args === 1) options.args = undefined;
      else options.lines = options.replace = undefined;
    } else if (flag === "s") options.chars = positive(value, flag);
    else if (flag === "r") options.noRunIfEmpty = true;
    else if (flag === "t") options.trace = true;
    else if (flag === "x") options.exit = true;
    else if (flag === "P") count(value, "number for -P option");
    else if (flag === "p" || flag === "o") throw new UsageError(`-${flag} needs a terminal, which is not available here`);
    else throw new UsageError(`invalid option -- '${flag}'`);
  };

  let i = 0;
  for (; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      i++;
      break;
    }
    if (!arg.startsWith("-") || arg === "-") break;
    const next = (flag: string) => {
      const value = argv[++i];
      if (value === undefined) throw new UsageError(`option requires an argument -- '${flag}'`);
      return value;
    };
    const long = /^--([^=]+)(?:=(.*))?$/s.exec(arg);
    if (long) {
      const flag = LONG[long[1]!];
      if (!flag) throw new UsageError(`unrecognized option '${arg}'`);
      set(flag, long[2] ?? ("danPs".includes(flag) ? next(flag) : ""));
      continue;
    }
    for (let j = 1; j < arg.length; j++) {
      const flag = arg[j]!;
      if ("0rtxpo".includes(flag)) {
        set(flag, "");
        continue;
      }
      // `-e`, `-i`, `-l` 의 값은 붙여 쓴 것만이다.
      set(flag, arg.slice(j + 1) || ("daEILnPs".includes(flag) ? next(flag) : ""));
      break;
    }
  }
  return { options, command: argv.length > i ? argv.slice(i) : ["echo"] };
}

function delimiter(value: string): string {
  const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0", "\\": "\\", a: "\x07", b: "\b", f: "\f", v: "\v" };
  const code = /^\\(?:x([0-9A-Fa-f]{1,2})|([0-7]{1,3}))$/.exec(value);
  if (code) return String.fromCharCode(code[1] ? parseInt(code[1], 16) : parseInt(code[2]!, 8));
  const found = value.startsWith("\\") ? simple[value.slice(1)] : value;
  if (found === undefined || [...found].length !== 1) throw new UsageError(`Invalid input delimiter specification ${value}`);
  return found;
}

/** 입력을 줄마다 단어로 나눈다. 따옴표와 `\` 를 풀고, 빈칸으로 끝난 줄은 다음 줄과 이어진다. */
function words(text: string, whole: boolean): string[][] {
  const lines: string[][] = [];
  let line: string[] = [];
  let word: string | undefined;
  const flush = () => {
    if (word !== undefined) line.push(word);
    word = undefined;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\n") {
      const continued = !whole && word === undefined && line.length > 0 && /[ \t]/.test(text[i - 1] ?? "");
      flush();
      if (!continued && line.length > 0) {
        lines.push(line);
        line = [];
      }
    } else if ((c === " " || c === "\t") && !(whole && word !== undefined)) flush();
    else if (c === "'" || c === '"') {
      const end = text.indexOf(c, i + 1);
      const inner = end < 0 ? "\n" : text.slice(i + 1, end);
      if (inner.includes("\n")) {
        const kind = c === "'" ? "single" : "double";
        throw new UsageError(`unmatched ${kind} quote; by default quotes are special to xargs unless you use the -0 option`);
      }
      word = (word ?? "") + inner;
      i = end;
    } else if (c === "\\" && i + 1 < text.length) word = (word ?? "") + text[++i]!;
    else word = (word ?? "") + c;
  }
  flush();
  if (line.length > 0) lines.push(line);
  return lines;
}

async function xargs(call: Invocation): Promise<number> {
  const { options, command } = xargsOptions(call.argv);
  const text = decoder.decode(options.file === undefined || options.file === "-" ? call.stdin.read() : await call.fs.read(call.resolve(options.file)));
  let lines: string[][];
  const separator = options.null ? "\0" : options.delimiter;
  if (separator !== undefined) {
    const items = text.split(separator);
    if (items.at(-1) === "") items.pop();
    lines = items.map((item) => [item]);
  } else {
    lines = words(text, options.replace !== undefined);
    if (options.eof !== undefined) {
      const at = lines.findIndex((l) => l.includes(options.eof!));
      if (at >= 0) lines = [...lines.slice(0, at), lines[at]!.slice(0, lines[at]!.indexOf(options.eof))].filter((l) => l.length > 0);
    }
  }

  const size = (argv: readonly string[]) => argv.reduce((n, a) => n + encoder.encode(a).length + 1, 0);
  const runs: string[][] = [];
  if (options.replace !== undefined) {
    for (const [item] of lines) runs.push(command.map((part, i) => (i === 0 ? part : part.replaceAll(options.replace!, () => item!))));
    for (const run of runs) if (size(run) > options.chars) throw new UsageError("argument list too long");
  } else {
    const base = size(command);
    // `-L` 은 줄 묶음, 나머지는 단어 묶음이다. 길이가 넘으면 더 잘게 나눈다.
    const groups = options.lines === undefined ? lines.flat().map((w) => [w]) : lines;
    const limit = options.lines ?? options.args ?? Infinity;
    let batch: string[] = [];
    let held = 0;
    let length = base;
    const flush = () => {
      runs.push([...command, ...batch]);
      batch = [];
      held = 0;
      length = base;
    };
    for (const group of groups) {
      const add = size(group);
      if (base + add > options.chars) throw new UsageError("argument line too long");
      if (held > 0 && length + add > options.chars) {
        if (options.exit) throw new UsageError("argument list too long");
        flush();
      }
      batch.push(...group);
      length += add;
      if (++held >= limit) flush();
    }
    if (held > 0 || (runs.length === 0 && !options.noRunIfEmpty)) flush();
  }
  if (runs.length > MAX_RUNS) throw new UsageError(`too many commands (${runs.length}); use -n with a larger number`);

  let status = 0;
  for (const run of runs) {
    if (options.trace) call.stderr.write(`${run.join(" ")}\n`);
    const code = await call.run(run, { stdin: new Input() });
    if (code === 126 || code === 127) return code;
    if (code === 255) {
      call.stderr.write(`xargs: ${run[0]}: exited with status 255; aborting\n`);
      return 124;
    }
    if (code !== 0) status = 123;
  }
  return status;
}

/** GNU xargs 는 잘못 쓴 옵션에도 exit 1 이다. */
async function runXargs(call: Invocation): Promise<number> {
  try {
    return await xargs(call);
  } catch (error) {
    call.report(error);
    return 1;
  }
}

/** cmd `sort [/r] [/+n] [/unique] [/c] [/o 파일] [파일]`. 대소문자는 `/c` 를 줄 때만 가린다. */
async function cmdSort(call: Invocation): Promise<number> {
  const column = Math.max(0, count(call.value("column") ?? "1", "column") - 1);
  const names = await operands(call, call.args);
  if (names.length > 1) throw new UsageError("Input file specified two times.");
  const { list, failed } = await sources(call, names);
  if (failed) return 1;
  const cased = call.has("case");
  const collator = new Intl.Collator("en", { sensitivity: cased ? "variant" : "accent" });
  const compare = (a: string, b: string) => collator.compare(a.slice(column), b.slice(column));
  let lines = textLines(concat(list.map((s) => s.data))).sort(compare);
  if (call.has("reverse")) lines.reverse();
  if (call.has("unique")) lines = lines.filter((line, i) => i === 0 || collator.compare(line, lines[i - 1]!) !== 0);
  const data = encoder.encode(lines.map((line) => `${line}\n`).join(""));
  const target = call.value("output");
  if (target === undefined) call.stdout.write(data);
  else await call.fs.write(call.resolve(target), data);
  return 0;
}

export function registerFilter(registry: CommandRegistry): void {
  coreutil(registry, "sort", "koStT", true);
  coreutil(registry, "uniq", "fsw", true);
  coreutil(registry, "cut", "bcdfO", true);
  coreutil(registry, "tr", "", false);
  registry.register({ names: { posix: ["sed"] }, raw: true, run: sed });
  registry.register({ names: { posix: ["patch"] }, raw: true, run: patch });
  registry.register({ names: { posix: ["xargs"] }, raw: true, run: runXargs });
  registry.register(
    rewritten(
      {
        names: { cmd: ["sort"] },
        options: [
          { key: "column", cmd: ["/+"], value: true },
          { key: "reverse", cmd: ["/r", "/reverse"] },
          { key: "unique", cmd: ["/uni", "/unique"] },
          { key: "case", cmd: ["/c", "/case_sensitive"] },
          { key: "output", cmd: ["/o", "/output"], value: true },
          { key: "memory", cmd: ["/m", "/memory"], value: true },
          { key: "locale", cmd: ["/l", "/locale"], value: true },
          { key: "record", cmd: ["/rec", "/record_maximum"], value: true },
          { key: "temporary", cmd: ["/t", "/temporary"], value: true },
        ],
        noGlob: true,
        run: cmdSort,
      },
      // `/+3` 은 세 번째 글자부터 비교한다.
      (argv) => argv.map((a) => a.replace(/^\/\+(?=\d+$)/, "/+:")),
    ),
  );
}
