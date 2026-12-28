// 메타데이터와 존재 확인: stat, Get-Item, test, [, if, Test-Path.

import { statObject } from "../shell/objects.js";
import { UsageError, type CommandRegistry, type Invocation } from "../shell/registry.js";
import type { Stat } from "../vfs/ops.js";
import { formatPath, type CfsPath } from "../vfs/path.js";
import {
  canonical,
  entryJson,
  JSON_OPTION,
  missingOperand,
  PATH_OPTIONS,
  pathArgs,
  pipedPaths,
  takeJson,
  tryStat,
  writeJson,
} from "./common.js";

const KINDS = { file: "regular file", dir: "directory", symlink: "symbolic link", native: "native document" };

/** 권한은 읽기 전용 여부만 안다. */
export function modeText(stat: Stat): string {
  const write = stat.readOnly ? "-" : "w";
  if (stat.kind === "dir") return `dr${write}xr-xr-x`;
  if (stat.kind === "symlink") return "lrwxrwxrwx";
  return `-r${write}-r--r--`;
}

export function modeOctal(stat: Stat): string {
  if (stat.kind === "dir") return stat.readOnly ? "555" : "755";
  if (stat.kind === "symlink") return "777";
  return stat.readOnly ? "444" : "644";
}

const seconds = (iso: string) => String(Math.floor(new Date(iso).getTime() / 1000));
const stamp = (iso: string) => iso.replace("T", " ").replace("Z", " +0000");

function format(template: string, stat: Stat, name: string): string {
  const values: Record<string, string> = {
    n: name,
    N: `'${name}'`,
    s: String(stat.size),
    F: stat.kind === "file" && stat.size === 0 ? "regular empty file" : KINDS[stat.kind],
    y: stamp(stat.mtime),
    Y: seconds(stat.mtime),
    z: stamp(stat.mtime),
    Z: seconds(stat.mtime),
    w: stamp(stat.ctime),
    W: seconds(stat.ctime),
    A: modeText(stat),
    a: modeOctal(stat),
    "%": "%",
  };
  return template.replace(/%(.)/g, (all, key: string) => {
    const value = values[key];
    if (value === undefined) throw new UsageError(`unsupported format sequence: ${all}`);
    return value;
  });
}

async function stat(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  if (args.length === 0) missingOperand();
  const template = call.value("format") ?? call.value("printf");
  const found: unknown[] = [];
  let status = 0;
  for (const arg of args) {
    try {
      const path = call.resolve(arg);
      const info = call.has("follow") ? (await canonical(call, path)).stat : await call.fs.stat(path);
      if (json) found.push(entryJson(path, info));
      else if (template !== undefined) {
        const text = format(template, info, arg);
        call.stdout.write(call.has("printf") ? text.replace(/\\n/g, "\n").replace(/\\t/g, "\t") : `${text}\n`);
      } else {
        call.stdout.write(
          [
            `  File: ${arg}`,
            `  Size: ${info.size}\t${format("%F", info, arg)}`,
            `Access: (0${modeOctal(info)}/${modeText(info)})`,
            `Modify: ${stamp(info.mtime)}`,
            ` Birth: ${stamp(info.ctime)}`,
            `    Id: ${info.id}`,
            ...(info.hash ? [`  Hash: ${info.hash.algorithm}:${info.hash.value}`] : []),
          ].join("\n") + "\n",
        );
      }
    } catch (error) {
      call.report(error, arg);
      status = 1;
    }
  }
  if (json) writeJson(call, found);
  return status;
}

async function getItem(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  const inputs = pipedPaths(call) ?? (await pathArgs(call, args));
  if (inputs.length === 0) missingOperand();
  const found: unknown[] = [];
  let status = 0;
  for (const input of inputs) {
    try {
      const path = call.resolve(input);
      const info = await call.fs.stat(path);
      if (json) found.push(entryJson(path, info));
      else call.stdout.writeObject(statObject(info, path));
    } catch (error) {
      call.report(error, input);
      status = 1;
    }
  }
  if (json) writeJson(call, found);
  return status;
}

async function testPath(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  const inputs = [...call.values("path"), ...args, ...call.values("literal")];
  if (inputs.length === 0) missingOperand();
  const type = (call.value("type") ?? "Any").toLowerCase();
  if (!["any", "container", "leaf"].includes(type)) throw new UsageError(`Cannot bind parameter 'PathType'. '${type}' is not valid.`);
  const results: { path: string; exists: boolean }[] = [];
  for (const input of inputs) {
    const matches = call.values("literal").includes(input) ? [input] : await call.glob(input);
    let exists = false;
    for (const match of matches) {
      const info = await tryStat(call, call.resolve(match));
      if (info && (type === "any" || (type === "container") === (info.kind === "dir"))) exists = true;
    }
    results.push({ path: input, exists });
  }
  if (json) writeJson(call, results);
  else call.stdout.write(results.map((r) => (r.exists ? "True\n" : "False\n")).join(""));
  return 0;
}

const FILE_TESTS = new Set(["-e", "-a", "-f", "-d", "-s", "-r", "-w", "-x", "-L", "-h"]);

/** POSIX test. `-o`, `-a`, `!`, `( )` 를 우선순위대로 읽는다. */
async function evaluate(call: Invocation, words: string[]): Promise<boolean> {
  let at = 0;
  const info = async (arg: string, follow = true): Promise<{ stat: Stat; path: CfsPath } | undefined> => {
    if (arg === "") return undefined;
    const path = call.resolve(arg);
    const found = await tryStat(call, path);
    if (!found) return undefined;
    return follow && found.kind === "symlink" ? canonical(call, path) : { stat: found, path };
  };
  const number = (text: string) => {
    if (!/^\s*-?\d+\s*$/.test(text)) throw new UsageError(`${text}: integer expression expected`);
    return Number(text);
  };
  const binary: Record<string, (a: string, b: string) => boolean | Promise<boolean>> = {
    "=": (a, b) => a === b,
    "==": (a, b) => a === b,
    "!=": (a, b) => a !== b,
    "-eq": (a, b) => number(a) === number(b),
    "-ne": (a, b) => number(a) !== number(b),
    "-lt": (a, b) => number(a) < number(b),
    "-le": (a, b) => number(a) <= number(b),
    "-gt": (a, b) => number(a) > number(b),
    "-ge": (a, b) => number(a) >= number(b),
    "-nt": async (a, b) => ((await info(a))?.stat.mtime ?? "") > ((await info(b))?.stat.mtime ?? ""),
    "-ot": async (a, b) => ((await info(a))?.stat.mtime ?? "~") < ((await info(b))?.stat.mtime ?? "~"),
    "-ef": async (a, b) => {
      const [x, y] = [await info(a), await info(b)];
      return x !== undefined && x.stat.id === y?.stat.id;
    },
  };

  const primary = async (): Promise<boolean> => {
    const word = words[at];
    if (word === undefined) throw new UsageError("argument expected");
    const operator = words[at + 1];
    if (operator !== undefined && Object.hasOwn(binary, operator) && at + 2 < words.length) {
      at += 3;
      return binary[operator]!(word, words[at - 1]!);
    }
    if (word === "!") {
      at++;
      return !(await primary());
    }
    if (word === "(") {
      at++;
      const value = await or();
      if (words[at++] !== ")") throw new UsageError("missing ')'");
      return value;
    }
    if (operator !== undefined && (FILE_TESTS.has(word) || word === "-z" || word === "-n")) {
      at += 2;
      if (word === "-z") return operator === "";
      if (word === "-n") return operator !== "";
      const found = await info(operator, word !== "-L" && word !== "-h");
      if (!found) return false;
      const { stat } = found;
      if (word === "-f") return stat.kind === "file" || stat.kind === "native";
      if (word === "-d") return stat.kind === "dir";
      if (word === "-s") return stat.size > 0 || stat.kind === "dir";
      if (word === "-w") return !stat.readOnly;
      if (word === "-x") return stat.kind === "dir";
      if (word === "-L" || word === "-h") return stat.kind === "symlink";
      return true;
    }
    at++;
    return word !== "";
  };
  const and = async (): Promise<boolean> => {
    let value = await primary();
    while (words[at] === "-a") {
      at++;
      value = (await primary()) && value;
    }
    return value;
  };
  const or = async (): Promise<boolean> => {
    let value = await and();
    while (words[at] === "-o") {
      at++;
      value = (await and()) || value;
    }
    return value;
  };

  if (words.length === 0) return false;
  // 인자가 하나면 비었는지만 본다(`test -f`).
  if (words.length === 1) return words[0] !== "";
  const value = await or();
  if (at < words.length) throw new UsageError("too many arguments");
  return value;
}

async function test(call: Invocation): Promise<number> {
  const words = [...call.args];
  if (call.name === "[" && words.pop() !== "]") throw new UsageError("missing ']'");
  try {
    return (await evaluate(call, words)) ? 0 : 1;
  } catch (error) {
    if (error instanceof UsageError) throw error;
    call.report(error);
    return 2;
  }
}

/** `if [/i] [not] exist 경로 | errorlevel N | a==b  명령`. 괄호 블록과 else 는 구문 트리가 `branches` 로 준다. */
async function ifCommand(call: Invocation): Promise<number> {
  const words = [...call.args];
  const take = (word: string) => words[0]?.toLowerCase() === word && (words.shift(), true);
  const insensitive = take("/i");
  const negated = take("not");
  const syntax = () => new UsageError("The syntax of the command is incorrect.");
  let value: boolean;
  if (take("exist")) {
    const arg = words.shift();
    if (arg === undefined) throw syntax();
    value = false;
    for (const match of await call.glob(arg)) if (await tryStat(call, call.resolve(match))) value = true;
  } else if (take("errorlevel")) {
    const level = words.shift();
    if (level === undefined || !/^\d+$/.test(level)) throw syntax();
    value = call.state.status >= Number(level);
  } else {
    let left = words.shift();
    let right: string;
    const at = left?.indexOf("==") ?? -1;
    if (left !== undefined && at >= 0) {
      right = left.slice(at + 2);
      left = left.slice(0, at);
      if (right === "") right = words.shift() ?? "";
    } else {
      const next = words.shift();
      if (next === undefined || !next.startsWith("==")) throw syntax();
      right = next.slice(2) || (words.shift() ?? "");
    }
    const fold = (s: string) => (insensitive ? s.toLowerCase() : s);
    value = fold(left ?? "") === fold(right);
  }
  const { branches } = call;
  if (branches) {
    if (words.length > 0) throw syntax();
    if (value !== negated) return branches.then();
    return branches.else ? branches.else() : call.state.status;
  }
  if (words.length === 0) throw syntax();
  return value !== negated ? call.run(words) : call.state.status;
}

export function registerExist(registry: CommandRegistry): void {
  registry.register({
    names: { posix: ["stat"] },
    options: [
      { key: "format", posix: ["-c", "--format"], value: true },
      { key: "printf", posix: ["--printf"], value: true },
      { key: "follow", posix: ["-L", "--dereference"] },
      JSON_OPTION,
    ],
    run: stat,
  });
  registry.register({
    names: { powershell: ["Get-Item"] },
    options: [...PATH_OPTIONS, { key: "force", powershell: ["-Force"] }, JSON_OPTION],
    noGlob: true,
    run: getItem,
  });
  registry.register({
    names: { powershell: ["Get-ItemProperty"] },
    options: [...PATH_OPTIONS, JSON_OPTION],
    noGlob: true,
    run: getItem,
  });
  registry.register({
    names: { powershell: ["Test-Path"] },
    options: [...PATH_OPTIONS, { key: "type", powershell: ["-PathType"], value: true }, JSON_OPTION],
    noGlob: true,
    run: testPath,
  });
  registry.register({ names: { posix: ["test", "["] }, raw: true, run: test });
  registry.register({ names: { cmd: ["if"] }, raw: true, noGlob: true, run: ifCommand });
}
