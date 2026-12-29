// 현재 위치와 경로 조각: pwd, cd, realpath, readlink, basename, dirname, Split-Path, Join-Path, Resolve-Path.

import { UsageError, type CommandRegistry, type Invocation } from "../shell/registry.js";
import { VfsError } from "../vfs/errors.js";
import { formatPath, type CfsPath } from "../vfs/path.js";
import {
  canonical,
  JSON_OPTION,
  missingOperand,
  PATH_OPTIONS,
  pathArgs,
  takeJson,
  tryStat,
  writeJson,
} from "./common.js";

const shown = (call: Invocation, path: CfsPath) => formatPath(path, call.dialect);

/** 폴더인지 확인하고 그 경로를 돌려준다. */
async function directory(call: Invocation, arg: string): Promise<CfsPath> {
  const path = call.resolve(arg);
  if ((await call.fs.stat(path)).kind === "dir") return path;
  const real = await canonical(call, path);
  if (real.stat.kind !== "dir") throw new VfsError("ENOTDIR", arg);
  return path;
}

function moveTo(call: Invocation, path: CfsPath): void {
  call.state.vars.set("OLDPWD", formatPath(call.state.cwd));
  call.state.cwd = { ...path, trailingSlash: false };
}

async function cd(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  const report = () => json && writeJson(call, { cwd: formatPath(call.state.cwd) });

  if (call.dialect === "cmd") {
    // `cd My Folder` 는 따옴표 없이도 한 경로다.
    const arg = args.join(" ");
    if (arg === "") {
      if (json) report();
      else call.stdout.write(`${shown(call, call.state.cwd)}\n`);
      return 0;
    }
    const path = await directory(call, arg);
    const { drive } = call.state.cwd;
    // `/d` 없이 다른 드라이브를 가리키면 그 드라이브의 위치만 바뀐다.
    if (!call.has("drive") && drive !== null && path.drive !== null && path.drive !== drive) {
      call.state.driveCwd.set(path.drive, path.segments);
    } else {
      if (drive !== null && drive !== path.drive) call.state.driveCwd.set(drive, call.state.cwd.segments);
      moveTo(call, path);
    }
    report();
    return 0;
  }

  const values = await pathArgs(call, args);
  if (values.length > 1) throw new UsageError("too many arguments");
  let arg = values[0];
  if (arg === "-" && call.dialect === "posix") {
    const previous = call.state.vars.get("OLDPWD");
    if (previous === undefined) throw new UsageError("OLDPWD not set");
    moveTo(call, await directory(call, previous));
    if (!json) call.stdout.write(`${shown(call, call.state.cwd)}\n`);
  } else {
    if (arg === undefined && !call.home) throw new UsageError("default mount is not set");
    moveTo(call, await directory(call, arg ?? formatPath(call.home!)));
  }
  report();
  return 0;
}

async function pwd(call: Invocation): Promise<number> {
  const { json } = takeJson(call);
  if (json) writeJson(call, { cwd: formatPath(call.state.cwd) });
  else if (call.dialect === "powershell") call.stdout.writeObject({ properties: { Path: shown(call, call.state.cwd) } });
  else call.stdout.write(`${shown(call, call.state.cwd)}\n`);
  return 0;
}

async function realpath(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  if (args.length === 0) missingOperand();
  const results: unknown[] = [];
  let status = 0;
  for (const arg of args) {
    try {
      const path = call.resolve(arg);
      let real: CfsPath;
      if (call.has("missing")) real = (await tryStat(call, path)) ? (await canonical(call, path)).path : path;
      else if (call.has("existing") || (await tryStat(call, path))) real = (await canonical(call, path)).path;
      else {
        // 마지막 마디는 없어도 된다.
        const parent = (await canonical(call, { ...path, segments: path.segments.slice(0, -1) })).path;
        real = { ...parent, segments: [...parent.segments, path.segments.at(-1)!] };
      }
      results.push({ input: arg, path: formatPath(real) });
      if (!json) call.stdout.write(`${shown(call, real)}\n`);
    } catch (error) {
      call.report(error, arg);
      status = 1;
    }
  }
  if (json) writeJson(call, results);
  return status;
}

async function readlink(call: Invocation): Promise<number> {
  if (call.has("canonical")) return realpath(call);
  const { args } = takeJson(call);
  if (args.length === 0) missingOperand();
  let status = 0;
  for (const arg of args) {
    try {
      const path = call.resolve(arg);
      const stat = await tryStat(call, path);
      // GNU readlink 는 링크가 아니면 말없이 1 이다.
      if (stat?.kind !== "symlink") {
        status = 1;
        continue;
      }
      const target = await call.fs.at(path, (ops, inner) => {
        if (!ops.readlink) throw new VfsError("ENOTSUP", inner);
        return ops.readlink(inner);
      });
      call.stdout.write(`${formatPath({ ...path, segments: target.split("/").filter(Boolean) })}\n`);
    } catch (error) {
      call.report(error, arg);
      status = 1;
    }
  }
  return status;
}

/** 끝의 구분자를 뗀 뒤 마지막 마디와 앞부분으로 나눈다. */
function split(path: string, windows: boolean): { parent: string; leaf: string } {
  const separator = windows ? /[/\\]/ : /\//;
  let end = path.length;
  while (end > 1 && separator.test(path[end - 1]!)) end--;
  const text = path.slice(0, end);
  let at = text.length - 1;
  while (at >= 0 && !separator.test(text[at]!)) at--;
  if (at < 0) return { parent: "", leaf: text };
  if (text.length === 1) return { parent: text, leaf: text };
  let head = at;
  while (head > 0 && separator.test(text[head - 1]!)) head--;
  return { parent: text.slice(0, head) || text[at]!, leaf: text.slice(at + 1) };
}

async function basename(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  if (args.length === 0) missingOperand();
  const many = call.has("multiple") || call.has("suffix");
  if (!many && args.length > 2) throw new UsageError(`extra operand '${args[2]}'`);
  const suffix = many ? call.value("suffix") : args[1];
  const names = (many ? args : args.slice(0, 1)).map((arg) => {
    const { leaf } = split(arg, false);
    return suffix && leaf !== suffix && leaf.endsWith(suffix) ? leaf.slice(0, -suffix.length) : leaf;
  });
  if (json) writeJson(call, names);
  else call.stdout.write(names.map((n) => `${n}\n`).join(""));
  return 0;
}

async function dirname(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  if (args.length === 0) missingOperand();
  const names = args.map((arg) => split(arg, false).parent || ".");
  if (json) writeJson(call, names);
  else call.stdout.write(names.map((n) => `${n}\n`).join(""));
  return 0;
}

async function splitPath(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  const inputs = [...call.values("path"), ...args, ...call.values("literal")];
  if (inputs.length === 0) missingOperand();
  const out: string[] = [];
  for (const input of inputs) {
    const { parent, leaf } = split(input, true);
    const dot = leaf.lastIndexOf(".");
    const qualifier = /^([^/\\:]+:)/.exec(input)?.[1];
    if (call.has("leaf")) out.push(leaf);
    else if (call.has("leafbase")) out.push(dot > 0 ? leaf.slice(0, dot) : leaf);
    else if (call.has("extension")) out.push(dot >= 0 ? leaf.slice(dot) : "");
    else if (call.has("qualifier")) {
      if (!qualifier) throw new UsageError(`Cannot parse path because path '${input}' does not have a qualifier specified.`);
      out.push(qualifier);
    } else if (call.has("noqualifier")) out.push(input.slice(qualifier?.length ?? 0));
    else if (call.has("absolute")) out.push(qualifier || /^[/\\]/.test(input) ? "True" : "False");
    else out.push(/^[^/\\:]+:$/.test(parent) ? `${parent}\\` : parent);
  }
  if (json) writeJson(call, out);
  else call.stdout.write(out.map((n) => `${n}\n`).join(""));
  return 0;
}

async function joinPath(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  const positional = [...args];
  const heads = call.values("path").length > 0 ? call.values("path") : positional.splice(0, 1);
  const tails = [...call.values("childpath"), ...positional];
  if (heads.length === 0 || tails.length === 0) missingOperand();
  const out = heads.map((head) =>
    tails.reduce((joined, part) => `${joined.replace(/[/\\]+$/, "")}\\${part.replace(/^[/\\]+/, "")}`, head).replaceAll("/", "\\"),
  );
  if (json) writeJson(call, out);
  else call.stdout.write(out.map((n) => `${n}\n`).join(""));
  return 0;
}

async function resolvePathCommand(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  const inputs = await pathArgs(call, args);
  if (inputs.length === 0) missingOperand();
  const found: string[] = [];
  let status = 0;
  for (const input of inputs) {
    try {
      const path = call.resolve(input);
      await call.fs.stat(path);
      found.push(shown(call, path));
    } catch (error) {
      call.report(error, input);
      status = 1;
    }
  }
  if (json) writeJson(call, found.map((path) => ({ path })));
  else for (const path of found) call.stdout.writeObject({ properties: { Path: path } });
  return status;
}

export function registerLocation(registry: CommandRegistry): void {
  registry.register({
    names: { posix: ["pwd"], powershell: ["Get-Location"] },
    options: [{ key: "logical", posix: ["-L"] }, { key: "physical", posix: ["-P"] }, JSON_OPTION],
    run: pwd,
  });
  registry.register({
    names: { posix: ["cd"], cmd: ["cd", "chdir"], powershell: ["Set-Location"] },
    options: [
      { key: "drive", cmd: ["/d"] },
      { key: "logical", posix: ["-L"] },
      { key: "physical", posix: ["-P"] },
      ...PATH_OPTIONS,
      JSON_OPTION,
    ],
    run: cd,
  });
  const canonicalOptions = [
    { key: "canonical", posix: ["-f", "--canonicalize"] },
    { key: "existing", posix: ["-e", "--canonicalize-existing"] },
    { key: "missing", posix: ["-m", "--canonicalize-missing"] },
    JSON_OPTION,
  ];
  registry.register({ names: { posix: ["realpath"] }, options: canonicalOptions, run: realpath });
  registry.register({ names: { posix: ["readlink"] }, options: canonicalOptions, run: readlink });
  registry.register({
    names: { posix: ["basename"] },
    options: [
      { key: "multiple", posix: ["-a", "--multiple"] },
      { key: "suffix", posix: ["-s", "--suffix"], value: true },
      JSON_OPTION,
    ],
    run: basename,
  });
  registry.register({ names: { posix: ["dirname"] }, options: [JSON_OPTION], run: dirname });
  registry.register({
    names: { powershell: ["Split-Path"] },
    options: [
      ...PATH_OPTIONS,
      { key: "parent", powershell: ["-Parent"] },
      { key: "leaf", powershell: ["-Leaf"] },
      { key: "leafbase", powershell: ["-LeafBase"] },
      { key: "extension", powershell: ["-Extension"] },
      { key: "qualifier", powershell: ["-Qualifier"] },
      { key: "noqualifier", powershell: ["-NoQualifier"] },
      { key: "absolute", powershell: ["-IsAbsolute"] },
      JSON_OPTION,
    ],
    noGlob: true,
    run: splitPath,
  });
  registry.register({
    names: { powershell: ["Join-Path"] },
    options: [
      { key: "path", powershell: ["-Path"], value: true },
      { key: "childpath", powershell: ["-ChildPath", "-AdditionalChildPath"], value: true },
      JSON_OPTION,
    ],
    noGlob: true,
    run: joinPath,
  });
  registry.register({
    names: { powershell: ["Resolve-Path"] },
    options: [...PATH_OPTIONS, JSON_OPTION],
    noGlob: true,
    run: resolvePathCommand,
  });
}
