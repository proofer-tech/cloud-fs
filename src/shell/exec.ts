// 구문 트리를 돌린다. 서버 안에서만 돌고 외부 셸이나 프로세스를 띄우지 않는다.

import { errorText, isVfsError, VfsError, type Dialect, type Errno } from "../vfs/errors.js";
import { formatPath, resolvePath, VIRTUAL_ROOT, type CfsPath } from "../vfs/path.js";
import type { Control } from "./control.js";
import { ShellSyntaxError, type ForLoop, type Pipeline, type Script, type SimpleCommand, type Word } from "./ast.js";
import { parseCmd } from "./cmd.js";
import { detectDialect } from "./detect.js";
import { expandValue, expandWord, globText, lookupVariable, type ExpandContext } from "./expand.js";
import { isNullDevice, ShellFs, TimeLimit, type Conflict, type Mounts } from "./fs.js";
import { escapeGlob } from "./glob.js";
import { Input, Output } from "./io.js";
import { iterate } from "./forloop.js";
import { parsePosix } from "./posix.js";
import { parsePowerShell } from "./powershell.js";
import { writeValue } from "./psexpr.js";
import {
  parseOptions,
  takesValue,
  UsageError,
  type CommandRegistry,
  type CommandSpec,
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
  /** 마운트, 워크스페이스, 팀 명령이 쓴다. */
  control?: Control;
  env?: Record<string, string>;
  stdin?: string | Uint8Array;
  /** 주면 source 를 파싱하지 않고 이 인자 그대로 명령 하나를 부른다(`fs_*` 도구). */
  argv?: string[];
  dirStack?: CfsPath[];
  /** cmd 의 드라이브별 현재 위치. 앞 exec 의 결과를 넘기면 이어진다. */
  driveCwd?: Record<string, string[]>;
  /** 시간 한도. `at`(ms)이 지나면 남은 일을 하지 않고 `seconds` 를 알린다. */
  limit?: { at: number; seconds: number };
}

export interface ExecResult {
  stdout: Uint8Array;
  stderr: string;
  exitCode: number;
  cwd: CfsPath;
  dirStack: CfsPath[];
  /** 실행을 마친 뒤의 현재 워크스페이스. 개인이면 `me` 다. */
  workspace: string;
  conflicts: Conflict[];
  /** 마지막으로 난 파일 에러의 이름. */
  errno?: Errno;
  /** 실제로 쓴 방언. `auto` 면 판정 결과다. */
  dialect: Dialect;
  driveCwd: Record<string, string[]>;
}

interface Run {
  options: ExecOptions;
  dialect: Dialect;
  fs: ShellFs;
  errno?: Errno;
  /** 시간 한도에 걸린 명령. */
  stoppedAt?: string;
}

export const PARSERS: Record<Dialect, (source: string) => Script> = {
  posix: parsePosix,
  cmd: parseCmd,
  powershell: parsePowerShell,
};

export async function exec(source: string, options: ExecOptions, shell: Dialect | "auto" = "posix"): Promise<ExecResult> {
  const dialect = shell === "auto" ? detectDialect(source) : shell;
  const run: Run = { options, dialect, fs: new ShellFs(options.mounts, options.workspace, options.limit?.at) };
  const state: ShellState = {
    workspace: options.workspace,
    home: options.home,
    cwd: options.cwd ?? VIRTUAL_ROOT,
    dirStack: [...(options.dirStack ?? [])],
    vars: new Map(Object.entries(options.env ?? {})),
    status: 0,
    driveCwd: new Map(Object.entries(options.driveCwd ?? {})),
  };
  const input = typeof options.stdin === "string" ? new TextEncoder().encode(options.stdin) : options.stdin;
  const streams: Streams = { stdin: new Input(input), stdout: new Output(), stderr: new Output() };
  // 리다이렉트에 섞이지 않게 맨 앞에 직접 쓴다.
  if (shell === "auto") streams.stderr.write(`cfs: shell auto: ${dialect}\n`);

  let script: Script = [];
  try {
    if (!options.argv) script = PARSERS[dialect](source);
  } catch (error) {
    if (!(error instanceof ShellSyntaxError)) throw error;
    const failed = syntaxError(dialect, error.message);
    streams.stderr.write(failed.stderr);
    state.status = failed.exitCode;
  }

  if (options.argv) state.status = await invoke(run, options.argv, state, streams);
  else await runScript(run, script, state, streams);

  // 리다이렉트로 가려지지 않게 마지막에 붙인다.
  for (const c of run.fs.conflicts) {
    streams.stderr.write(`cfs: conflict: ${c.path} changed since it was read; saved as ${c.copyPath}\n`);
  }

  if (run.fs.expired) {
    const during = run.stoppedAt ? ` while running \`${run.stoppedAt}\`` : "";
    streams.stderr.write(
      `cfs: stopped at the ${options.limit!.seconds}s time limit${during}. The output is partial and later commands did not run. ` +
        "Changes made before this are kept: check them before running it again. To finish in time, search a narrower folder.\n",
    );
    state.status = 124;
  }

  return {
    stdout: streams.stdout.bytes(),
    stderr: new TextDecoder().decode(streams.stderr.bytes()),
    exitCode: state.status,
    cwd: state.cwd,
    dirStack: state.dirStack,
    workspace: state.workspace ?? "me",
    conflicts: run.fs.conflicts,
    ...(run.errno ? { errno: run.errno } : {}),
    dialect,
    driveCwd: Object.fromEntries(state.driveCwd),
  };
}

async function runScript(run: Run, script: Script, state: ShellState, streams: Streams): Promise<void> {
  for (const list of script) {
    await runPipeline(run, list.first, state, streams);
    for (const { op, pipeline } of list.rest) {
      if ((op === "&&") === (state.status === 0)) await runPipeline(run, pipeline, state, streams);
    }
  }
}

async function runPipeline(run: Run, pipeline: Pipeline, state: ShellState, streams: Streams): Promise<void> {
  if (run.fs.expired) return;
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
    // PowerShell 의 객체가 그대로 넘어가게 출력 통째를 준다.
    if (last) break;
    // 괄호 안의 읽기나 식이 실패하면 멈춘다. 이어 가면 `Set-Content` 가 원본을 빈 내용으로 덮는다.
    if (command.expression && status !== 0 && stdout.empty) break;
    stdin = new Input(stdout);
  }
  state.status = status;
}

/** 파일 연산이 그 상태의 워크스페이스를 보게 한다. 바꾸지 않았으면 표의 기본값을 쓴다. */
function enter(run: Run, state: ShellState): void {
  const current = state.workspace ?? "me";
  run.fs.switched = current === (run.options.workspace ?? "me") ? undefined : current;
}

const copyState = (state: ShellState): ShellState => ({
  workspace: state.workspace,
  home: state.home,
  cwd: state.cwd,
  dirStack: [...state.dirStack],
  vars: new Map(state.vars),
  status: state.status,
  driveCwd: new Map(state.driveCwd),
});

/** posix 의 따옴표로 남은 `~` 와 cmd 의 `~` 는 홈이 아니라 그 이름의 파일이다. */
function resolveArg(run: Run, state: ShellState, arg: string): CfsPath {
  let path = run.dialect !== "powershell" && arg.startsWith("~") ? `./${arg}` : arg;
  if (run.dialect === "cmd" && /^nul:?$/i.test(arg)) path = "/dev/null";
  return resolvePath(path, {
    cwd: state.cwd,
    home: state.home,
    dialect: run.dialect,
    driveCwd: run.dialect === "cmd" ? (drive) => (drive === state.cwd.drive ? undefined : state.driveCwd.get(drive)) : undefined,
  });
}

function syntaxError(dialect: Dialect, message: string): { stderr: string; exitCode: number } {
  if (dialect === "posix") return { stderr: `cfs: ${message}\n`, exitCode: 2 };
  if (dialect === "cmd") return { stderr: `The syntax of the command is incorrect.\ncfs: ${message}\n`, exitCode: 1 };
  return { stderr: `ParserError: ${message}\n`, exitCode: 1 };
}

function notFound(dialect: Dialect, name: string): { stderr: string; exitCode: number } {
  if (dialect === "posix") return { stderr: `${name}: command not found\n`, exitCode: 127 };
  if (dialect === "cmd") {
    return { stderr: `'${name}' is not recognized as an internal or external command,\noperable program or batch file.\n`, exitCode: 9009 };
  }
  const line = `${name}: The term '${name}' is not recognized as a name of a cmdlet, function, script file, or executable program.`;
  return { stderr: `${line}\n`, exitCode: 1 };
}

function describe(run: Run, error: unknown, name: string, path?: string): { stderr: string; exitCode: number } {
  // 한도 안내는 exec 끝에 한 번만 낸다.
  if (error instanceof TimeLimit) return { stderr: "", exitCode: 124 };
  if (error instanceof UsageError) {
    // cmd 의 에러 문구에는 명령 이름이 붙지 않는다.
    const prefix = run.dialect === "cmd" ? "" : `${name}: `;
    return { stderr: `${prefix}${error.message}\n`, exitCode: run.dialect === "posix" ? 2 : 1 };
  }
  if (isVfsError(error)) {
    run.errno = error.code;
    return errorText(error, run.dialect, { command: name, path });
  }
  return { stderr: `${name}: ${error instanceof Error ? error.message : String(error)}\n`, exitCode: 1 };
}

interface FileSink {
  path: CfsPath;
  append: boolean;
  output: Output;
}

async function runCommand(run: Run, command: SimpleCommand, state: ShellState, streams: Streams): Promise<number> {
  enter(run, state);
  if (command.loop) return runFor(run, command.loop, state, streams);
  const context: ExpandContext = {
    dialect: run.dialect,
    state,
    home: state.home,
    fs: run.fs,
    resolve: (path) => resolveArg(run, state, path),
  };
  let { stdin, stdout, stderr } = streams;
  const sinks: FileSink[] = [];
  const argv: string[] = [];
  const joined = new Set<number>();
  let status = 0;

  try {
    let spec: CommandSpec | undefined;
    for (const [i, word] of command.words.entries()) {
      // cmd 와 PowerShell 의 명령 이름은 와일드카드가 아니다(`?`, `%`).
      const value = run.dialect === "powershell" && spec && argv.length > 1 && takesValue(spec, argv.at(-1)!, run.dialect);
      const glob = argv.length === 0 ? run.dialect === "posix" : !spec?.noGlob && !value;
      const fields = await expandWord(word, context, glob);
      if (command.joined?.has(i)) for (const k of fields.keys()) joined.add(argv.length + k);
      argv.push(...fields);
      if (argv.length > 0) spec ??= run.options.registry.lookup(argv[0]!, run.dialect);
    }

    for (const redirect of command.redirects) {
      if (redirect.kind === "dup") {
        const target = redirect.to === 1 ? stdout : stderr;
        if (redirect.fd === 1) stdout = target;
        else stderr = target;
        continue;
      }
      // `2>$null` 은 버린다.
      const nothing = run.dialect === "powershell" && isNull(redirect.target);
      const names = nothing ? ["/dev/null"] : await expandWord(redirect.target, context);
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

  const inner: Streams = { stdin, stdout, stderr };
  if (command.block) {
    await runScript(run, command.block, state, inner);
    enter(run, state);
    return await close(run, sinks, streams.stderr, state.status);
  }

  if (command.expression) {
    status = await runExpression(run, command.expression, context, inner);
    return await close(run, sinks, streams.stderr, status);
  }

  const body = (script: Script) => async () => {
    await runScript(run, script, state, inner);
    enter(run, state);
    return state.status;
  };
  const branches = command.branch && {
    then: body(command.branch.then),
    ...(command.branch.else ? { else: body(command.branch.else) } : {}),
  };

  const assigned = command.assignments.map(({ name, value }) => [name, value] as const);
  if (argv.length === 0) {
    for (const [name, value] of assigned) state.vars.set(name, expandValue(value, context));
  } else {
    // `X=1 cmd` 의 값은 그 명령에만 보인다.
    const before = new Map(assigned.map(([name]) => [name, state.vars.get(name)]));
    for (const [name, value] of assigned) state.vars.set(name, expandValue(value, context));
    status = await invoke(run, argv, state, inner, joined, branches);
    for (const [name, value] of before) {
      if (value === undefined) state.vars.delete(name);
      else state.vars.set(name, value);
    }
  }
  return await close(run, sinks, streams.stderr, status);
}

/** `( 명령 ) -replace ...`. 명령을 끝까지 돌려 모은 출력에 식을 적용한다. */
async function runExpression(
  run: Run,
  { source, evaluate }: NonNullable<SimpleCommand["expression"]>,
  context: ExpandContext,
  streams: Streams,
): Promise<number> {
  const { state } = context;
  const collected = new Output();
  await runScript(run, source, state, { ...streams, stdout: collected });
  enter(run, state);
  if (state.status !== 0 && collected.empty) return state.status;
  try {
    writeValue(streams.stdout, evaluate({ item: collectedValue(collected), variable: (name) => lookupVariable(name, context) }));
  } catch (error) {
    const failed = describe(run, error, "cfs");
    streams.stderr.write(failed.stderr);
    return failed.exitCode;
  }
  return state.status;
}

/** 명령의 출력을 PowerShell 값으로 읽는다. 하나면 그 값, 여럿이면 배열, 없으면 undefined 다. */
function collectedValue(output: Output): unknown {
  const decoder = new TextDecoder();
  const single = output.string();
  if (single) return decoder.decode(single);
  const lines = () => {
    const all = decoder.decode(output.bytes()).split(/\r?\n/);
    if (all.at(-1) === "") all.pop();
    return all;
  };
  const items: unknown[] = output.objects()?.map((o) => ("value" in o ? o.value : o)) ?? lines();
  return items.length > 1 ? items : items[0];
}

async function runFor(run: Run, loop: ForLoop, state: ShellState, streams: Streams): Promise<number> {
  const context: ExpandContext = {
    dialect: run.dialect,
    state,
    home: state.home,
    fs: run.fs,
    resolve: (path) => resolveArg(run, state, path),
  };
  try {
    state.status = 0;
    await iterate(loop, context, async (body) => {
      await runScript(run, body, state, streams);
      enter(run, state);
    });
  } catch (error) {
    const failed = describe(run, error, "for");
    streams.stderr.write(failed.stderr);
    state.status = failed.exitCode;
  }
  return state.status;
}

/** 리다이렉트로 모은 출력을 쓴다. 쓰기에 실패하면 exit 1 이다. */
async function close(run: Run, sinks: FileSink[], stderr: Output, status: number): Promise<number> {
  // 리다이렉트는 대상을 이미 비웠으므로 한도를 넘었어도 모은 출력은 쓴다.
  run.fs.finishing = true;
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
  run.fs.finishing = false;
  return status;
}

const isNull = (word: Word) => word.length === 1 && word[0]!.kind === "var" && word[0]!.name.toLowerCase() === "null";

/** `G:` 로 드라이브를 바꾼다. cmd 는 그 드라이브에서 있던 위치로, PowerShell 도 같다. */
async function switchDrive(run: Run, name: string, state: ShellState, streams: Streams): Promise<number> {
  const drive = name[0]!.toUpperCase();
  if (state.cwd.drive === drive) return 0;
  const target: CfsPath = {
    ...(state.cwd.workspace === undefined ? {} : { workspace: state.cwd.workspace }),
    drive,
    segments: state.driveCwd.get(drive) ?? [],
    trailingSlash: false,
  };
  try {
    await run.fs.stat({ ...target, segments: [] });
  } catch (error) {
    if (!isVfsError(error, "ENOENT")) {
      const failed = describe(run, error, name);
      streams.stderr.write(failed.stderr);
      return failed.exitCode;
    }
    const message = run.dialect === "cmd" ? "The system cannot find the drive specified." : `${name}: Cannot find drive. A drive with the name '${drive}' does not exist.`;
    streams.stderr.write(`${message}\n`);
    return 1;
  }
  if (state.cwd.drive !== null) state.driveCwd.set(state.cwd.drive, state.cwd.segments);
  state.cwd = target;
  return 0;
}

async function invoke(
  run: Run,
  argv: string[],
  state: ShellState,
  streams: Streams,
  joined?: ReadonlySet<number>,
  branches?: Invocation["branches"],
): Promise<number> {
  let [name, ...rest] = argv as [string, ...string[]];
  if (run.dialect !== "posix" && /^[A-Za-z]:$/.test(name) && rest.length === 0) return switchDrive(run, name, state, streams);
  let spec = run.options.registry.lookup(name, run.dialect);
  // cmd 는 `dir/s`, `cd..`, `cd\` 처럼 붙여 쓸 수 있다.
  const glued = !spec && run.dialect === "cmd" ? /^([A-Za-z]+)([\\/]|\.\.)(.*)$/.exec(name) : null;
  if (glued && run.options.registry.lookup(glued[1]!, run.dialect)) {
    name = glued[1]!;
    rest = [glued[2]! + glued[3]!, ...rest];
    spec = run.options.registry.lookup(name, run.dialect);
  }
  if (!spec) {
    const failed = notFound(run.dialect, name);
    streams.stderr.write(failed.stderr);
    return failed.exitCode;
  }
  // PowerShell 의 에러는 별칭이 아니라 정식 cmdlet 이름을 앞에 붙인다.
  const shown = run.dialect === "powershell" ? (spec.names.powershell?.[0] ?? name) : name;
  const resolve = (arg: string) => resolveArg(run, state, arg);
  try {
    // 자리는 argv 기준이라 이름 하나를 뺀다.
    const parsed = parseOptions(spec, rest, run.dialect, joined && new Set([...joined].map((i) => i - 1)));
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
      home: state.home,
      control: run.options.control,
      branches,
      state,
      resolve,
      glob: (arg) => {
        const windows = run.dialect !== "posix";
        // posix 의 인자는 해석기가 이미 풀었다. 따옴표로 남긴 글자를 다시 맞추지 않는다.
        const pattern = windows ? arg.replaceAll("\\", "/") : escapeGlob(arg);
        return globText(arg, pattern, { dialect: run.dialect, fs: run.fs, resolve });
      },
      names: () => run.options.registry.names(run.dialect),
      report: (error, path) => streams.stderr.write(describe(run, error, shown, path).stderr),
      run: async (next, override) => {
        if (next.length === 0) return 0;
        const { cwd, ...redirected } = override ?? {};
        const inner = copyState(state);
        if (cwd) inner.cwd = cwd;
        const status = await invoke(run, next, inner, { ...streams, ...redirected });
        enter(run, state);
        return status;
      },
      script: async (source, override) => {
        const target = { ...streams, ...override };
        const inner = copyState(state);
        try {
          await runScript(run, PARSERS[run.dialect](source), inner, target);
          enter(run, state);
          return inner.status;
        } catch (error) {
          if (!(error instanceof ShellSyntaxError)) throw error;
          const failed = syntaxError(run.dialect, error.message);
          target.stderr.write(failed.stderr);
          return failed.exitCode;
        }
      },
    };
    return await spec.run(call);
  } catch (error) {
    const failed = describe(run, error, shown);
    streams.stderr.write(failed.stderr);
    return failed.exitCode;
  } finally {
    if (run.fs.expired) run.stoppedAt ??= argv.join(" ").slice(0, 200);
  }
}
