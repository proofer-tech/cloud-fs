// 구문 트리를 돌린다. 서버 안에서만 돌고 외부 셸이나 프로세스를 띄우지 않는다.

import { errorText, isVfsError, VfsError, type Dialect } from "../vfs/errors.js";
import { formatPath, resolvePath, VIRTUAL_ROOT, type CfsPath } from "../vfs/path.js";
import { ShellSyntaxError, type Pipeline, type Script, type SimpleCommand } from "./ast.js";
import { expandValue, expandWord, type ExpandContext } from "./expand.js";
import { isNullDevice, ShellFs, type Conflict, type Mounts } from "./fs.js";
import { Input, Output } from "./io.js";
import { parsePosix } from "./posix.js";
import {
  parseOptions,
  UsageError,
  type CommandRegistry,
  type Invocation,
  type ShellState,
  type Streams,
} from "./registry.js";

export interface ExecOptions {
  mounts: Mounts;
  registry: CommandRegistry;
  /** 생략하면 가상 루트 `/` 다. */
  cwd?: CfsPath;
  /** `~` 가 가리키는 기본 마운트 루트. */
  home?: CfsPath;
  /** 지금 워크스페이스 이름. 판 기억이 `cfs://<워크스페이스>/` 표기와 만나게 한다. */
  workspace?: string;
  env?: Record<string, string>;
  stdin?: string | Uint8Array;
  dirStack?: CfsPath[];
}

export interface ExecResult {
  stdout: Uint8Array;
  stderr: string;
  exitCode: number;
  cwd: CfsPath;
  dirStack: CfsPath[];
  conflicts: Conflict[];
}

interface Run {
  options: ExecOptions;
  dialect: Dialect;
  fs: ShellFs;
}

const PARSERS: Partial<Record<Dialect, (source: string) => Script>> = { posix: parsePosix };

export async function exec(source: string, options: ExecOptions, dialect: Dialect = "posix"): Promise<ExecResult> {
  const run: Run = { options, dialect, fs: new ShellFs(options.mounts, options.workspace) };
  const state: ShellState = {
    cwd: options.cwd ?? VIRTUAL_ROOT,
    dirStack: [...(options.dirStack ?? [])],
    vars: new Map(Object.entries(options.env ?? {})),
    status: 0,
  };
  const input = typeof options.stdin === "string" ? new TextEncoder().encode(options.stdin) : options.stdin;
  const streams: Streams = { stdin: new Input(input), stdout: new Output(), stderr: new Output() };

  let script: Script = [];
  try {
    const parse = PARSERS[dialect];
    if (!parse) throw new ShellSyntaxError(`shell not supported: ${dialect}`);
    script = parse(source);
  } catch (error) {
    if (!(error instanceof ShellSyntaxError)) throw error;
    streams.stderr.write(`cfs: ${error.message}\n`);
    state.status = 2;
  }

  for (const list of script) {
    await runPipeline(run, list.first, state, streams);
    for (const { op, pipeline } of list.rest) {
      if ((op === "&&") === (state.status === 0)) await runPipeline(run, pipeline, state, streams);
    }
  }

  // 리다이렉트로 가려지지 않게 마지막에 붙인다.
  for (const c of run.fs.conflicts) {
    streams.stderr.write(`cfs: conflict: ${c.path} changed since it was read; saved as ${c.copyPath}\n`);
  }

  return {
    stdout: streams.stdout.bytes(),
    stderr: new TextDecoder().decode(streams.stderr.bytes()),
    exitCode: state.status,
    cwd: state.cwd,
    dirStack: state.dirStack,
    conflicts: run.fs.conflicts,
  };
}

async function runPipeline(run: Run, pipeline: Pipeline, state: ShellState, streams: Streams): Promise<void> {
  if (pipeline.length === 1) {
    state.status = await runCommand(run, pipeline[0]!, state, streams);
    return;
  }
  let stdin = streams.stdin;
  let status = 0;
  for (const [i, command] of pipeline.entries()) {
    const last = i === pipeline.length - 1;
    const stdout = last ? streams.stdout : new Output();
    // bash 처럼 파이프의 각 명령은 cwd 와 변수를 따로 가진다.
    status = await runCommand(run, command, copyState(state), { stdin, stdout, stderr: streams.stderr });
    if (!last) stdin = new Input(stdout.bytes());
  }
  state.status = status;
}

const copyState = (state: ShellState): ShellState => ({
  cwd: state.cwd,
  dirStack: [...state.dirStack],
  vars: new Map(state.vars),
  status: state.status,
});

/** 따옴표로 남은 `~` 는 홈이 아니라 그 이름의 파일이다. */
function resolveArg(run: Run, state: ShellState, arg: string): CfsPath {
  const path = run.dialect === "posix" && arg.startsWith("~") ? `./${arg}` : arg;
  return resolvePath(path, { cwd: state.cwd, home: run.options.home, dialect: run.dialect });
}

function describe(run: Run, error: unknown, name: string, path?: string): { stderr: string; exitCode: number } {
  if (error instanceof UsageError) return { stderr: `${name}: ${error.message}\n`, exitCode: 2 };
  if (isVfsError(error)) return errorText(error, run.dialect, { command: name, path });
  return { stderr: `${name}: ${error instanceof Error ? error.message : String(error)}\n`, exitCode: 1 };
}

interface FileSink {
  path: CfsPath;
  append: boolean;
  output: Output;
}

async function runCommand(run: Run, command: SimpleCommand, state: ShellState, streams: Streams): Promise<number> {
  const context: ExpandContext = {
    state,
    home: run.options.home,
    fs: run.fs,
    resolve: (path) => resolveArg(run, state, path),
  };
  let { stdin, stdout, stderr } = streams;
  const sinks: FileSink[] = [];
  let argv: string[] = [];
  let status = 0;

  try {
    for (const word of command.words) argv.push(...(await expandWord(word, context)));

    for (const redirect of command.redirects) {
      if (redirect.kind === "dup") {
        const target = redirect.to === 1 ? stdout : stderr;
        if (redirect.fd === 1) stdout = target;
        else stderr = target;
        continue;
      }
      const names = await expandWord(redirect.target, context);
      if (names.length !== 1) {
        stderr.write("cfs: ambiguous redirect\n");
        return await close(run, sinks, stderr, 1);
      }
      let path = context.resolve(names[0]!);
      if (redirect.mode === "read") {
        stdin = new Input(await run.fs.read(path));
        continue;
      }
      // bash 처럼 명령을 돌리기 전에 연다. 열 수 없으면 명령을 돌리지 않는다.
      const append = redirect.mode === "append";
      if (!isNullDevice(path)) {
        if (path.trailingSlash) await run.fs.stat(path);
        if (append) {
          const stat = await run.fs.create(path, undefined, false);
          if (stat.readOnly) throw new VfsError(stat.kind === "native" ? "EROFS" : "EACCES", formatPath(path));
        } else {
          // 비우는 단계에서 충돌하면 출력도 그 복사본에 쓴다.
          const { conflict } = await run.fs.write(path, new Uint8Array());
          if (conflict) path = resolvePath(conflict.copyPath);
        }
      }
      const output = new Output();
      sinks.push({ path, append, output });
      if (redirect.fd === 1) stdout = output;
      else stderr = output;
    }
  } catch (error) {
    // 열기에 실패한 리다이렉트 앞의 `2>` 는 이 에러를 받는다.
    const failed = describe(run, error, "cfs");
    stderr.write(failed.stderr);
    return await close(run, sinks, streams.stderr, failed.exitCode);
  }

  const assigned = command.assignments.map(({ name, value }) => [name, value] as const);
  if (argv.length === 0) {
    for (const [name, value] of assigned) state.vars.set(name, expandValue(value, context));
  } else {
    // `X=1 cmd` 의 값은 그 명령에만 보인다.
    const before = new Map(assigned.map(([name]) => [name, state.vars.get(name)]));
    for (const [name, value] of assigned) state.vars.set(name, expandValue(value, context));
    status = await invoke(run, argv, state, { stdin, stdout, stderr });
    for (const [name, value] of before) {
      if (value === undefined) state.vars.delete(name);
      else state.vars.set(name, value);
    }
  }
  return await close(run, sinks, streams.stderr, status);
}

/** 리다이렉트로 모은 출력을 쓴다. 쓰기에 실패하면 exit 1 이다. */
async function close(run: Run, sinks: FileSink[], stderr: Output, status: number): Promise<number> {
  for (const sink of sinks) {
    const data = sink.output.bytes();
    if (data.length === 0) continue;
    try {
      if (sink.append) await run.fs.append(sink.path, data);
      else await run.fs.write(sink.path, data);
    } catch (error) {
      const failed = describe(run, error, "cfs");
      stderr.write(failed.stderr);
      status = failed.exitCode;
    }
  }
  return status;
}

async function invoke(run: Run, argv: string[], state: ShellState, streams: Streams): Promise<number> {
  const [name, ...rest] = argv as [string, ...string[]];
  const spec = run.options.registry.lookup(name, run.dialect);
  if (!spec) {
    streams.stderr.write(`${name}: command not found\n`);
    return 127;
  }
  try {
    const parsed = parseOptions(spec, rest, run.dialect);
    const call: Invocation = {
      ...streams,
      name,
      dialect: run.dialect,
      argv: rest,
      args: parsed.args,
      has: (key) => parsed.options.has(key),
      value: (key) => parsed.options.get(key)?.at(-1),
      values: (key) => parsed.options.get(key) ?? [],
      fs: run.fs,
      state,
      resolve: (arg) => resolveArg(run, state, arg),
      report: (error, path) => streams.stderr.write(describe(run, error, name, path).stderr),
      run: async (next, override) => {
        if (next.length === 0) return 0;
        return invoke(run, next, copyState(state), { ...streams, ...override });
      },
    };
    return await spec.run(call);
  } catch (error) {
    const failed = describe(run, error, name);
    streams.stderr.write(failed.stderr);
    return failed.exitCode;
  }
}
