// 쓰기: touch, echo, printf, tee, Set-Content, Add-Content, Out-File, New-Item, Write-Output.
// `>`, `>>` 는 해석기(`shell/exec.ts`)가 한다. `sed -i`, `patch` 는 `filter.ts` 에 있다.

import { concat, Output } from "../shell/io.js";
import { getProperty, statObject } from "../shell/objects.js";
import { UsageError, type CommandRegistry, type CommandSpec, type Invocation, type OptionSpec } from "../shell/registry.js";
import { VfsError } from "../vfs/errors.js";
import { formatPath, type CfsPath } from "../vfs/path.js";
import {
  canonical,
  decoder,
  encoder,
  missingOperand,
  operands,
  PATH_OPTIONS,
  pathArgs,
  tryStat,
} from "./common.js";
import { makeDirs, parentOf, PS_COMMON, refuseConfirm, reporter, show } from "./mutate.js";

// touch

/** `-t [[CC]YY]MMDDhhmm[.ss]`. 시각은 UTC 다. */
function stampTime(value: string): Date {
  const found = /^(\d{2}|\d{4})?(\d\d)(\d\d)(\d\d)(\d\d)(?:\.(\d\d))?$/.exec(value);
  if (!found) throw new UsageError(`invalid date format '${value}'`);
  const [, year, month, day, hour, minute, second] = found;
  const full = year === undefined ? new Date().getUTCFullYear() : year.length === 4 ? Number(year) : Number(year) + (Number(year) < 69 ? 2000 : 1900);
  return new Date(Date.UTC(full, Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second ?? 0)));
}

/** 시간대를 적지 않은 시각은 UTC 로 읽는다. */
function parseTime(value: string): Date {
  if (value.toLowerCase() === "now") return new Date();
  if (/^@\d+$/.test(value)) return new Date(Number(value.slice(1)) * 1000);
  const local = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d(?::\d\d(?:\.\d+)?)?)$/.exec(value);
  const date = new Date(local ? `${local[1]}T${local[2]}Z` : value);
  if (Number.isNaN(date.getTime())) throw new UsageError(`invalid date format '${value}'`);
  return date;
}

/** 없으면 만들고, 있으면 수정 시각을 바꾼다. */
export async function touchFile(call: Invocation, path: CfsPath, time: Date | undefined, create = true): Promise<void> {
  if (await tryStat(call, path)) {
    await call.fs.utimens(path, (time ?? new Date()).toISOString());
    return;
  }
  if (!create) return;
  if (path.trailingSlash) throw new VfsError("ENOENT", formatPath(path));
  await call.fs.create(path, new Uint8Array(), false);
  if (time) await call.fs.utimens(path, time.toISOString());
}

async function touch(call: Invocation): Promise<number> {
  const names = await operands(call, call.args);
  if (names.length === 0) missingOperand();
  const date = call.value("date");
  const stamp = call.value("stamp");
  const reference = call.value("reference");
  let time = date !== undefined ? parseTime(date) : stamp !== undefined ? stampTime(stamp) : undefined;
  if (reference !== undefined) time = new Date((await canonical(call, call.resolve(reference))).stat.mtime);
  // 읽은 시각은 드라이브에 없다. `-a` 만이면 바꿀 것이 없다.
  const accessOnly = call.has("access") && !call.has("modify");
  if (accessOnly) call.stderr.write("cfs: access times are not stored; only new files are created\n");
  let status = 0;
  for (const name of names) {
    try {
      const path = call.resolve(name);
      if (accessOnly && (await tryStat(call, path))) continue;
      await touchFile(call, path, time, !call.has("nocreate"));
    } catch (error) {
      call.report(error, name);
      status = 1;
    }
  }
  return status;
}

/** PowerShell `(Get-Item f).LastWriteTime = 값`. 파서가 이 명령으로 바꾼다. */
async function setLastWriteTime(call: Invocation): Promise<number> {
  const [input, value] = call.args;
  if (input === undefined || value === undefined || call.args.length > 2) throw new UsageError("expected a path and a date");
  const path = call.resolve(input);
  await call.fs.stat(path);
  await call.fs.utimens(path, parseTime(value).toISOString());
  return 0;
}

// echo, printf

const SIMPLE_ESCAPES: Record<string, string> = { a: "\x07", b: "\b", e: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\" };

/** 역슬래시를 푼다. `\c` 를 만나면 stop 이다. 8진수와 16진수는 바이트 그대로다. */
function unescapeBytes(text: string, octal: RegExp): { bytes: Uint8Array; stop: boolean } {
  const out: Uint8Array[] = [];
  let at = 0;
  const pattern = new RegExp(`\\\\(?:(c)|x([0-9A-Fa-f]{1,2})|${octal.source}|u([0-9A-Fa-f]{1,4})|([abefnrtv\\\\]))`, "g");
  for (const m of text.matchAll(pattern)) {
    out.push(encoder.encode(text.slice(at, m.index)));
    at = m.index + m[0].length;
    const [, stop, hex, oct, unicode, simple] = m;
    if (stop) return { bytes: concat(out), stop: true };
    if (hex !== undefined) out.push(Uint8Array.of(parseInt(hex, 16)));
    else if (oct !== undefined) out.push(Uint8Array.of(parseInt(oct || "0", 8) & 0xff));
    else if (unicode !== undefined) out.push(encoder.encode(String.fromCharCode(parseInt(unicode, 16))));
    else out.push(encoder.encode(SIMPLE_ESCAPES[simple!]!));
  }
  out.push(encoder.encode(text.slice(at)));
  return { bytes: concat(out), stop: false };
}

async function echo(call: Invocation): Promise<number> {
  const args = [...call.args];
  let newline = true;
  let escapes = false;
  while (args.length > 0 && /^-[neE]+$/.test(args[0]!)) {
    for (const flag of args.shift()!.slice(1)) {
      if (flag === "n") newline = false;
      else escapes = flag === "e";
    }
  }
  const text = args.join(" ");
  const { bytes, stop } = escapes ? unescapeBytes(text, /0([0-7]{0,3})/) : { bytes: encoder.encode(text), stop: false };
  call.stdout.write(bytes);
  if (newline && !stop) call.stdout.write("\n");
  return 0;
}

const CONVERSION = /%(?:%|([-+ #0]*)(\*|\d+)?(?:\.(\*|\d*))?([diouxXfFeEgGcsb]))/g;

async function printf(call: Invocation): Promise<number> {
  const args = [...call.args];
  if (args[0] === "--") args.shift();
  const format = args.shift();
  if (format === undefined) missingOperand();
  let status = 0;
  let used = 0;
  let stopped = false;
  const next = () => (used < args.length ? args[used++]! : undefined);
  const number = () => {
    const value = next() ?? "0";
    const n = /^["']./su.test(value) ? value.codePointAt(1)! : Number(value);
    if (!Number.isNaN(n)) return n;
    call.stderr.write(`printf: ${value}: invalid number\n`);
    status = 1;
    return 0;
  };
  const literal = (text: string) => {
    const { bytes, stop } = unescapeBytes(text, /([0-7]{1,3})/);
    call.stdout.write(bytes);
    stopped ||= stop;
  };
  const convert = (flags: string, width: string | undefined, precision: string | undefined, kind: string) => {
    let w = width === "*" ? number() : Number(width ?? 0);
    if (w < 0) {
      flags += "-";
      w = -w;
    }
    const p = precision === undefined ? undefined : precision === "*" ? number() : Number(precision);
    let body: Uint8Array;
    let prefix = "";
    if (kind === "s" || kind === "b" || kind === "c") {
      let value = next() ?? "";
      if (kind === "c") value = [...value][0] ?? "";
      else if (p !== undefined) value = [...value].slice(0, p).join("");
      if (kind === "b") {
        const done = unescapeBytes(value, /0?([0-7]{1,3})/);
        body = done.bytes;
        stopped ||= done.stop;
      } else body = encoder.encode(value);
    } else {
      const n = number();
      const size = Math.abs(n);
      let digits: string;
      if ("diouxX".includes(kind)) {
        const base = kind === "o" ? 8 : kind === "x" || kind === "X" ? 16 : 10;
        digits = Math.trunc(size).toString(base).padStart(p ?? 1, "0");
        if (flags.includes("#") && base === 16 && size !== 0) prefix = "0x";
        if (flags.includes("#") && base === 8 && !digits.startsWith("0")) prefix = "0";
      } else if (kind === "f" || kind === "F") digits = size.toFixed(p ?? 6);
      else if (kind === "e" || kind === "E") digits = size.toExponential(p ?? 6).replace(/e([+-])(\d)$/, "e$10$2");
      else digits = String(Number(size.toPrecision(p || 6)));
      if (kind === "X" || kind === "E" || kind === "G") {
        digits = digits.toUpperCase();
        prefix = prefix.toUpperCase();
      }
      const sign = n < 0 ? "-" : flags.includes("+") ? "+" : flags.includes(" ") ? " " : "";
      prefix = sign + prefix;
      if (flags.includes("0") && !flags.includes("-") && !(p !== undefined && "diouxX".includes(kind))) {
        digits = digits.padStart(w - prefix.length, "0");
      }
      body = encoder.encode(digits);
    }
    const pad = " ".repeat(Math.max(0, w - body.length - prefix.length));
    if (!flags.includes("-")) call.stdout.write(pad);
    call.stdout.write(prefix);
    call.stdout.write(body);
    if (flags.includes("-")) call.stdout.write(pad);
  };

  // 인자가 남으면 서식을 처음부터 다시 쓴다.
  do {
    const before = used;
    let at = 0;
    for (const m of format.matchAll(CONVERSION)) {
      literal(format.slice(at, m.index));
      at = m.index + m[0].length;
      if (stopped) return status;
      if (m[0] === "%%") call.stdout.write("%");
      else convert(m[1]!, m[2], m[3], m[4]!);
      if (stopped) return status;
    }
    literal(format.slice(at));
    if (used === before) break;
  } while (used < args.length && !stopped);
  return status;
}

/** cmd `echo`. `echo.` 은 빈 줄이다. */
async function cmdEcho(call: Invocation): Promise<number> {
  // 해석기가 명령줄의 공백을 인자에 남긴다.
  const text = call.args.join("");
  if (call.name.length > 4) call.stdout.write(`${text}\n`);
  else if (text.trim() === "") call.stdout.write("ECHO is on.\n");
  else if (!/^(on|off)$/i.test(text.trim())) call.stdout.write(`${text}\n`);
  return 0;
}

async function writeOutput(call: Invocation): Promise<number> {
  if (call.args.length === 0) {
    const objects = call.stdin.readObjects();
    if (objects) for (const object of objects) call.stdout.writeObject(object);
    else call.stdout.write(call.stdin.read());
  }
  for (const arg of call.args) call.stdout.writeString(arg);
  return 0;
}

// tee

async function tee(call: Invocation): Promise<number> {
  const names = await operands(call, call.args);
  const data = call.stdin.read();
  call.stdout.write(data);
  let status = 0;
  for (const name of names) {
    try {
      const path = call.resolve(name);
      if (call.has("append")) await call.fs.append(path, data);
      else await call.fs.write(path, data);
    } catch (error) {
      call.report(error, name);
      status = 1;
    }
  }
  return status;
}

async function teeObject(call: Invocation): Promise<number> {
  const name = call.value("path") ?? call.value("literal") ?? call.args[0];
  if (name === undefined) missingOperand();
  const objects = call.stdin.readObjects();
  let data: Uint8Array;
  if (objects) {
    for (const object of objects) call.stdout.writeObject(object);
    const copy = new Output();
    for (const object of objects) copy.writeObject(object);
    data = copy.bytes();
  } else {
    data = call.stdin.read();
    call.stdout.write(data);
  }
  const path = call.resolve(name);
  if (call.has("append")) await call.fs.append(path, data);
  else await call.fs.write(path, data);
  return 0;
}

// Set-Content, Add-Content, Out-File

const ENCODINGS: Record<string, (text: string) => Uint8Array> = {
  utf8: (text) => encoder.encode(text),
  utf8nobom: (text) => encoder.encode(text),
  utf8bom: (text) => concat([Uint8Array.of(0xef, 0xbb, 0xbf), encoder.encode(text)]),
  ascii: (text) => encoder.encode(text.replace(/[^\x00-\x7f]/gu, "?")),
  unicode: (text) => concat([Uint8Array.of(0xff, 0xfe), Buffer.from(text, "utf16le")]),
};

function encoding(call: Invocation): ((text: string) => Uint8Array) | undefined {
  const name = call.value("encoding");
  if (name === undefined) return undefined;
  const found = ENCODINGS[name.toLowerCase().replaceAll("-", "")];
  if (!found) throw new UsageError(`Cannot bind parameter 'Encoding'. '${name}' is not supported.`);
  return found;
}

/** `-NoNewline`. 줄 사이의 줄바꿈도 빠지지만 문자열 하나(`-Raw`) 안의 줄바꿈은 남는다. */
const readJoined = (call: Invocation): Uint8Array =>
  call.stdin.readString() ?? encoder.encode(decoder.decode(call.stdin.read()).replace(/\r?\n/g, ""));

/** 파이프로 받은 것을 값 목록으로 바꾼다. 글자는 통째로 둔다. */
function pipedValues(call: Invocation): { values?: string[]; raw?: Uint8Array } {
  const objects = call.stdin.readObjects();
  if (objects) {
    return { values: objects.map((o) => o.text ?? String(getProperty(o, "FullName") ?? Object.values(o.properties).join(" "))) };
  }
  const raw = call.has("nonewline") ? readJoined(call) : call.stdin.read();
  return raw.length > 0 ? { raw } : {};
}

async function setContent(call: Invocation, append: boolean): Promise<number> {
  refuseConfirm(call);
  const positional = [...call.args];
  const given = call.values("path").length + call.values("literal").length > 0;
  const targets = await pathArgs(call, given ? [] : positional.splice(0, 1));
  if (targets.length === 0) missingOperand();
  const encode = encoding(call);
  const explicit = call.has("hasvalue") || call.values("value").length > 0 || positional.length > 0;
  const piped = explicit ? {} : pipedValues(call);
  const values = explicit ? [...call.values("value"), ...positional] : piped.values;
  const end = call.has("nonewline") ? "" : "\n";
  let data: Uint8Array;
  if (values) {
    const text = values.map((v) => `${v}${end}`).join("");
    data = encode ? encode(text) : encoder.encode(text);
  } else {
    // 파이프의 글자는 그대로 쓰되, 인코딩을 지정하면 다시 만든다.
    data = piped.raw ?? new Uint8Array();
    if (encode) data = encode(decoder.decode(data));
  }
  const report = reporter(call);
  let status = 0;
  for (const target of targets) {
    try {
      const path = call.resolve(target);
      if (call.has("whatif")) {
        call.stdout.write(`What if: Performing the operation "${append ? "Add" : "Set"} Content" on target "${show(call, path)}".\n`);
      } else if (append) await call.fs.append(path, data);
      else await call.fs.write(path, data);
    } catch (error) {
      report(error, target);
      status = 1;
    }
  }
  return status;
}

async function outFile(call: Invocation): Promise<number> {
  refuseConfirm(call);
  const target = call.value("path") ?? call.value("literal") ?? call.args[0];
  if (target === undefined) missingOperand();
  const path = call.resolve(target);
  const append = call.has("append");
  if (call.has("noclobber") && !append && (await tryStat(call, path))) throw new VfsError("EEXIST", formatPath(path));
  let data = call.has("nonewline") ? readJoined(call) : call.stdin.read();
  const encode = encoding(call);
  if (encode) data = encode(decoder.decode(data));
  if (call.has("whatif")) call.stdout.write(`What if: Performing the operation "Output to File" on target "${show(call, path)}".\n`);
  else if (append) await call.fs.append(path, data);
  else await call.fs.write(path, data);
  return 0;
}

// New-Item

const ITEM_TYPES: Record<string, "file" | "dir"> = { file: "file", directory: "dir", dir: "dir", d: "dir", f: "file" };

async function newItem(call: Invocation, forced?: "dir"): Promise<number> {
  refuseConfirm(call);
  const positional = [...call.args];
  let paths = call.values("path");
  if (paths.length === 0) paths = positional.splice(0, call.has("name") && positional.length === 0 ? 0 : 1);
  const name = call.value("name");
  if (paths.length === 0 && name === undefined) missingOperand();
  if (paths.length === 0) paths = ["."];
  if (positional.length > 0) {
    throw new UsageError(`A positional parameter cannot be found that accepts argument '${positional[0]}'.`);
  }
  const type = call.value("type") ?? "File";
  const kind = forced ?? ITEM_TYPES[type.toLowerCase()];
  if (!kind) throw new UsageError(`The type '${type}' is not supported. Use File or Directory.`);
  const piped = call.values("value").length === 0 ? pipedValues(call) : {};
  const value = call.values("value").length > 0 ? encoder.encode(call.values("value").join("\n")) : (piped.raw ?? (piped.values ? encoder.encode(piped.values.join("\n")) : undefined));
  const force = call.has("force");
  const report = reporter(call);
  let status = 0;
  for (const input of paths) {
    const target = name === undefined ? input : `${input.replace(/[/\\]$/, "")}\\${name}`;
    try {
      const path = call.resolve(target);
      if (call.has("whatif")) {
        call.stdout.write(`What if: Performing the operation "Create ${kind === "dir" ? "Directory" : "File"}" on target "${show(call, path)}".\n`);
        continue;
      }
      const existing = await tryStat(call, path);
      if (kind === "dir") {
        if (existing && !(force && existing.kind === "dir")) throw new VfsError("EEXIST", formatPath(path));
        await makeDirs(call, path);
      } else {
        if (existing && (!force || existing.kind === "dir")) throw new VfsError("EEXIST", formatPath(path));
        if (force) await makeDirs(call, parentOf(path));
        if (existing) await call.fs.write(path, value ?? new Uint8Array());
        else await call.fs.create(path, value ?? new Uint8Array(), true);
      }
      call.stdout.writeObject(statObject(await call.fs.stat(path), path));
    } catch (error) {
      report(error, target);
      status = 1;
    }
  }
  return status;
}

const CONTENT_OPTIONS: OptionSpec[] = [
  ...PATH_OPTIONS,
  ...PS_COMMON,
  { key: "value", powershell: ["-Value"], value: true },
  { key: "nonewline", powershell: ["-NoNewline"] },
  { key: "encoding", powershell: ["-Encoding"], value: true },
];

export function registerWrite(registry: CommandRegistry): void {
  const flag = (key: string, ...posix: string[]) => ({ key, posix });
  registry.register({
    names: { posix: ["touch"] },
    options: [
      flag("access", "-a"),
      flag("modify", "-m"),
      flag("nocreate", "-c", "--no-create"),
      flag("nodereference", "-h", "--no-dereference"),
      flag("force", "-f"),
      { key: "date", posix: ["-d", "--date"], value: true },
      { key: "stamp", posix: ["-t"], value: true },
      { key: "reference", posix: ["-r", "--reference"], value: true },
    ],
    run: touch,
  });
  registry.register({ names: { powershell: ["Set-LastWriteTime"] }, raw: true, noGlob: true, run: setLastWriteTime });
  registry.register({ names: { posix: ["echo"] }, raw: true, run: echo });
  registry.register({ names: { posix: ["printf"] }, raw: true, run: printf });
  registry.register({ names: { cmd: ["echo", "echo.", "echo("] }, raw: true, noGlob: true, run: cmdEcho });
  registry.register({ names: { powershell: ["Write-Output"] }, raw: true, noGlob: true, run: writeOutput });
  registry.register({
    names: { posix: ["tee"] },
    options: [flag("append", "-a", "--append"), flag("ignore", "-i", "--ignore-interrupts"), flag("pipe", "-p")],
    run: tee,
  });
  registry.register({
    names: { powershell: ["Tee-Object"] },
    options: [
      { key: "path", powershell: ["-FilePath"], value: true },
      { key: "literal", powershell: ["-LiteralPath"], value: true },
      { key: "append", powershell: ["-Append"] },
    ],
    run: teeObject,
  });

  const content = (name: string, append: boolean): CommandSpec => ({
    names: { powershell: [name] },
    options: CONTENT_OPTIONS,
    run: (call) => setContent(call, append),
  });
  registry.register(content("Set-Content", false));
  registry.register(content("Add-Content", true));
  registry.register({
    names: { powershell: ["Out-File"] },
    options: [
      { key: "path", powershell: ["-FilePath", "-Path"], value: true },
      { key: "literal", powershell: ["-LiteralPath"], value: true },
      { key: "append", powershell: ["-Append"] },
      { key: "noclobber", powershell: ["-NoClobber"] },
      { key: "nonewline", powershell: ["-NoNewline"] },
      { key: "encoding", powershell: ["-Encoding"], value: true },
      ...PS_COMMON,
    ],
    run: outFile,
  });
  registry.register({
    names: { powershell: ["Out-Null"] },
    run: async (call) => (call.stdin.read(), 0),
  });

  const itemOptions: OptionSpec[] = [
    { key: "path", powershell: ["-Path"], value: true },
    { key: "name", powershell: ["-Name"], value: true },
    { key: "type", powershell: ["-ItemType", "-Type"], value: true },
    { key: "value", powershell: ["-Value"], value: true },
    ...PS_COMMON,
  ];
  registry.register({ names: { powershell: ["New-Item"] }, options: itemOptions, run: (call) => newItem(call) });
  registry.register({ names: { powershell: ["mkdir", "md"] }, options: itemOptions, run: (call) => newItem(call, "dir") });
}
