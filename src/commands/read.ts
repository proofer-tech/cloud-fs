// 읽기와 세기: cat, tac, type, Get-Content, head, tail, more, wc, Measure-Object.

import { concat } from "../shell/io.js";
import { getProperty } from "../shell/objects.js";
import { UsageError, type CommandRegistry, type Invocation } from "../shell/registry.js";
import {
  count,
  decoder,
  JSON_OPTION,
  missingOperand,
  operands,
  PATH_OPTIONS,
  pathArgs,
  pipedPaths,
  rewritten,
  sources,
  splitLines,
  takeJson,
  writeJson,
} from "./common.js";

const newline = new Uint8Array([10]);

async function cat(call: Invocation): Promise<number> {
  const { list, failed } = await sources(call, await operands(call, call.args));
  const numbered = call.has("number") || call.has("nonblank");
  let line = 0;
  let blank = false;
  for (const { data } of list) {
    if (!numbered && !call.has("ends") && !call.has("squeeze")) {
      call.stdout.write(data);
      continue;
    }
    for (const bytes of splitLines(data)) {
      const ended = bytes.at(-1) === 10;
      const body = ended ? bytes.subarray(0, -1) : bytes;
      if (call.has("squeeze") && body.length === 0 && blank) continue;
      blank = body.length === 0;
      if (numbered && !(call.has("nonblank") && blank)) call.stdout.write(`${String(++line).padStart(6)}\t`);
      call.stdout.write(body);
      if (ended) call.stdout.write(call.has("ends") ? "$\n" : "\n");
    }
  }
  return failed ? 1 : 0;
}

async function tac(call: Invocation): Promise<number> {
  const { list, failed } = await sources(call, call.args);
  for (const { data } of list) for (const line of splitLines(data).reverse()) call.stdout.write(line);
  return failed ? 1 : 0;
}

/** cmd `type`. 파일이 여럿이면 이름을 stderr 에 먼저 적는다. */
async function type(call: Invocation): Promise<number> {
  if (call.args.length === 0) throw new UsageError("The syntax of the command is incorrect.");
  const names = await operands(call, call.args);
  let status = 0;
  for (const name of names) {
    try {
      const data = await call.fs.read(call.resolve(name));
      if (names.length > 1) call.stderr.write(`\n${name}\n\n\n`);
      call.stdout.write(data);
    } catch (error) {
      call.report(error, name);
      status = 1;
    }
  }
  return status;
}

async function getContent(call: Invocation): Promise<number> {
  const piped = pipedPaths(call);
  const names = piped ?? (await pathArgs(call, call.args));
  if (names.length === 0 && piped === undefined) missingOperand();
  const head = call.value("total");
  const tail = call.value("tail");
  if (head !== undefined && tail !== undefined) {
    throw new UsageError("The parameters TotalCount and Tail cannot be used together. Please specify only one parameter.");
  }
  let status = 0;
  for (const name of names) {
    let data: Uint8Array;
    try {
      data = await call.fs.read(call.resolve(name));
    } catch (error) {
      call.report(error, name);
      status = 1;
      continue;
    }
    if (head !== undefined) data = concat(splitLines(data).slice(0, count(head, "TotalCount")));
    else if (tail !== undefined) {
      const lines = splitLines(data);
      data = concat(lines.slice(Math.max(0, lines.length - count(tail, "Tail"))));
    }
    if (call.has("raw")) call.stdout.writeString(data, data);
    else call.stdout.write(data);
    // 줄 단위 출력이라 끝 줄바꿈이 붙는다. `-Raw` 와 바이너리는 그대로다.
    if (!call.has("raw") && data.length > 0 && data.at(-1) !== 10 && !data.includes(0)) call.stdout.write(newline);
  }
  return status;
}

/** `head`, `tail` 의 `-n`, `-c` 값. 부호를 함께 읽는다. */
function amount(call: Invocation): { bytes: boolean; sign: string; n: number } {
  const value = call.value("bytes") ?? call.value("lines") ?? "10";
  const parsed = /^([+-]?)(\d+)([KMG]?)$/.exec(value);
  if (!parsed) throw new UsageError(`invalid number: '${value}'`);
  const unit = 1024 ** (" KMG".indexOf(parsed[3] || " "));
  return { bytes: call.value("bytes") !== undefined, sign: parsed[1]!, n: Number(parsed[2]) * unit };
}

/** 파일의 일부만 필요하면 범위 읽기를 쓴다. */
async function headTail(call: Invocation, end: boolean): Promise<number> {
  const { bytes, sign, n } = amount(call);
  const names = await operands(call, call.args);
  const titled = call.has("verbose") || (names.length > 1 && !call.has("quiet"));
  const inputs = names.length > 0 ? names : ["-"];
  let status = 0;
  let written = false;
  for (const name of inputs) {
    let data: Uint8Array;
    try {
      if (name === "-") data = call.stdin.read();
      else {
        const path = call.resolve(name);
        if (bytes && !end && sign !== "-") data = await call.fs.read(path, 0, n);
        else if (bytes && end) {
          const stat = await call.fs.stat(path);
          // 바로가기와 네이티브 문서는 크기를 모르므로 다 읽는다.
          const from = sign === "+" ? Math.max(0, n - 1) : Math.max(0, stat.size - n);
          data = stat.kind === "file" ? await call.fs.read(path, from) : await call.fs.read(path);
          if (stat.kind !== "file") data = data.subarray(sign === "+" ? Math.max(0, n - 1) : Math.max(0, data.length - n));
        } else data = await call.fs.read(path);
      }
    } catch (error) {
      call.report(error, name);
      status = 1;
      continue;
    }
    if (titled) {
      call.stdout.write(`${written ? "\n" : ""}==> ${name === "-" ? "standard input" : name} <==\n`);
      written = true;
    }
    if (bytes) {
      if (!end) call.stdout.write(data.subarray(0, sign === "-" ? Math.max(0, data.length - n) : n));
      else if (name === "-") call.stdout.write(data.subarray(sign === "+" ? Math.max(0, n - 1) : Math.max(0, data.length - n)));
      else call.stdout.write(data);
      continue;
    }
    const lines = splitLines(data);
    const kept = !end
      ? lines.slice(0, sign === "-" ? Math.max(0, lines.length - n) : n)
      : lines.slice(sign === "+" ? Math.max(0, n - 1) : Math.max(0, lines.length - n));
    call.stdout.write(concat(kept));
  }
  return status;
}

/** cmd `more [+n] 파일`. 대화형이 없어 전부 낸다. */
async function more(call: Invocation): Promise<number> {
  const start = call.args.find((a) => /^\+\d+$/.test(a));
  const names = await operands(call, call.args.filter((a) => a !== start));
  const { list, failed } = await sources(call, names);
  for (const { data } of list) call.stdout.write(concat(splitLines(data).slice(Number(start ?? 0))));
  return failed ? 1 : 0;
}

interface Counts {
  lines: number;
  words: number;
  chars: number;
  bytes: number;
  longest: number;
}

function measure(data: Uint8Array): Counts {
  const text = decoder.decode(data);
  const lines = text.split("\n");
  return {
    lines: lines.length - 1,
    words: text.split(/\s+/).filter(Boolean).length,
    chars: [...text].length,
    bytes: data.length,
    longest: lines.reduce((w, l) => Math.max(w, [...l.replace(/\r$/, "")].length), 0),
  };
}

async function wc(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  const { list, failed } = await sources(call, args);
  const columns = (["lines", "words", "chars", "bytes", "longest"] as const).filter((k) => call.has(k));
  const shown = columns.length > 0 ? columns : (["lines", "words", "bytes"] as const);
  const rows = list.map((s) => ({ name: s.name, ...measure(s.data) }));
  if (list.length > 1) {
    const total: Counts & { name: string } = { name: "total", lines: 0, words: 0, chars: 0, bytes: 0, longest: 0 };
    for (const row of rows) {
      for (const k of ["lines", "words", "chars", "bytes"] as const) total[k] += row[k];
      total.longest = Math.max(total.longest, row.longest);
    }
    rows.push(total);
  }
  if (json) writeJson(call, rows);
  else {
    // GNU 는 값 하나만 셀 때는 붙여 쓰고, 표준 입력의 여러 열은 7칸이다.
    const sum = list.reduce((n, s) => n + s.data.length, 0);
    const width = shown.length === 1 && list.length === 1 ? 1 : list.some((s) => s.name === undefined) ? 7 : String(sum).length;
    for (const row of rows) {
      const cells = shown.map((k) => String(row[k]).padStart(width));
      call.stdout.write(`${[...cells, ...(row.name === undefined ? [] : [row.name])].join(" ")}\n`);
    }
  }
  return failed ? 1 : 0;
}

/** PowerShell `Measure-Object`. 객체를 받으면 개수와 속성 계산, 글자를 받으면 줄 단위다. */
async function measureObject(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  const property = call.value("property") ?? args[0];
  const objects = call.stdin.readObjects();
  const text = objects ? undefined : decoder.decode(call.stdin.read());
  const lines = text === undefined ? [] : text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const items: unknown[] = objects ? objects.map((o) => (property ? getProperty(o, property) : (o.value ?? o))) : lines;
  const present = items.filter((v) => v !== undefined && v !== null);
  const properties: Record<string, unknown> = {};

  if (call.has("line") || call.has("word") || call.has("character")) {
    const strings = objects ? present.map(String) : lines;
    if (call.has("line")) properties["Lines"] = strings.filter((s) => s.trim() !== "").length;
    if (call.has("word")) properties["Words"] = strings.reduce((n, s) => n + s.split(/\s+/).filter(Boolean).length, 0);
    if (call.has("character")) properties["Characters"] = strings.reduce((n, s) => n + [...s].length, 0);
  } else {
    properties["Count"] = present.length;
    const wanted = (["sum", "average", "maximum", "minimum"] as const).filter((k) => call.has(k));
    if (wanted.length > 0) {
      const numbers = present.map((v) => {
        const n = Number(v);
        if (Number.isNaN(n)) throw new UsageError(`Input object "${String(v)}" is not numeric.`);
        return n;
      });
      const sum = numbers.reduce((a, b) => a + b, 0);
      if (call.has("sum")) properties["Sum"] = sum;
      if (call.has("average")) properties["Average"] = numbers.length > 0 ? sum / numbers.length : 0;
      if (call.has("maximum")) properties["Maximum"] = numbers.length > 0 ? numbers.reduce((a, b) => Math.max(a, b)) : undefined;
      if (call.has("minimum")) properties["Minimum"] = numbers.length > 0 ? numbers.reduce((a, b) => Math.min(a, b)) : undefined;
    }
  }
  if (property) properties["Property"] = property;
  if (json) writeJson(call, properties);
  else call.stdout.writeObject({ properties });
  return 0;
}

export function registerRead(registry: CommandRegistry): void {
  const flag = (key: string, ...posix: string[]) => ({ key, posix });
  registry.register({
    names: { posix: ["cat"] },
    options: [
      flag("number", "-n", "--number"),
      flag("nonblank", "-b", "--number-nonblank"),
      flag("ends", "-E", "--show-ends"),
      flag("squeeze", "-s", "--squeeze-blank"),
      flag("unbuffered", "-u"),
    ],
    run: cat,
  });
  registry.register({ names: { posix: ["tac"] }, run: tac });
  registry.register({ names: { cmd: ["type"] }, run: type });
  registry.register({
    names: { powershell: ["Get-Content"] },
    options: [
      ...PATH_OPTIONS,
      { key: "total", powershell: ["-TotalCount", "-Head", "-First"], value: true },
      { key: "tail", powershell: ["-Tail", "-Last"], value: true },
      { key: "raw", powershell: ["-Raw"] },
    ],
    run: getContent,
  });
  for (const [name, end] of [["head", false], ["tail", true]] as const) {
    registry.register(
      rewritten(
        {
          names: { posix: [name] },
          options: [
            { key: "lines", posix: ["-n", "--lines"], value: true },
            { key: "bytes", posix: ["-c", "--bytes"], value: true },
            flag("quiet", "-q", "--quiet", "--silent"),
            flag("verbose", "-v", "--verbose"),
          ],
          run: (call) => headTail(call, end),
        },
        // `head -5`. `-n -2` 의 값은 그대로 둔다.
        (argv) => argv.flatMap((a, i) => (/^-\d+$/.test(a) && !/^(-[nc]|--lines|--bytes)$/.test(argv[i - 1] ?? "") ? ["-n", a.slice(1)] : [a])),
      ),
    );
  }
  registry.register({ names: { cmd: ["more"] }, raw: true, run: more });
  registry.register({
    names: { posix: ["wc"] },
    options: [
      flag("lines", "-l", "--lines"),
      flag("words", "-w", "--words"),
      flag("chars", "-m", "--chars"),
      flag("bytes", "-c", "--bytes"),
      flag("longest", "-L", "--max-line-length"),
      JSON_OPTION,
    ],
    run: wc,
  });
  registry.register({
    names: { powershell: ["Measure-Object"] },
    options: [
      { key: "property", powershell: ["-Property"], value: true },
      { key: "line", powershell: ["-Line"] },
      { key: "word", powershell: ["-Word"] },
      { key: "character", powershell: ["-Character"] },
      { key: "sum", powershell: ["-Sum"] },
      { key: "average", powershell: ["-Average"] },
      { key: "maximum", powershell: ["-Maximum"] },
      { key: "minimum", powershell: ["-Minimum"] },
      JSON_OPTION,
    ],
    run: measureObject,
  });
}
