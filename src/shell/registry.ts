// 명령 등록. 구현 하나를 방언별 이름과 옵션이 공유한다. 구현은 `src/commands/` 에 둔다.

import type { Dialect } from "../vfs/errors.js";
import type { CfsPath } from "../vfs/path.js";
import type { Control } from "./control.js";
import type { ShellFs } from "./fs.js";
import type { Input, Output } from "./io.js";

export interface OptionSpec {
  /** 구현이 읽는 이름. 방언과 상관없다. */
  key: string;
  /** `-r`, `--recursive` */
  posix?: string[];
  /** `/s` */
  cmd?: string[];
  /** `-Recurse` */
  powershell?: string[];
  /** 값을 받는 옵션이면 true. */
  value?: boolean;
}

export interface CommandSpec {
  names: Partial<Record<Dialect, string[]>>;
  options?: OptionSpec[];
  /** true 면 옵션을 풀지 않고 인자를 그대로 args 에 준다(`echo`, `find`, `test`). */
  raw?: boolean;
  /** true 면 인자의 와일드카드를 맞추지 않고 그대로 준다(`findstr`, `Where-Object`). 경로 인자는 glob 으로 푼다. */
  noGlob?: boolean;
  /** exit code 를 돌려준다. VfsError 는 던지면 해석기가 stderr 와 exit 1 로 바꾼다. */
  run(call: Invocation): Promise<number>;
}

export interface ShellState {
  /** `cfs ws use` 로 바꾼다. 없으면 개인 워크스페이스다. */
  workspace?: string;
  /** `~` 가 가리키는 기본 마운트 루트. 워크스페이스마다 다르다. */
  home?: CfsPath;
  cwd: CfsPath;
  dirStack: CfsPath[];
  vars: Map<string, string>;
  /** `$?` */
  status: number;
  /** cmd 의 드라이브별 현재 위치. `G:` 로 돌아올 때 쓴다. */
  driveCwd: Map<string, string[]>;
}

export interface Streams {
  stdin: Input;
  stdout: Output;
  stderr: Output;
}

export interface Invocation extends Streams {
  /** 사용자가 부른 이름(`cp`, `copy`, `Copy-Item`). */
  name: string;
  dialect: Dialect;
  /** 이름을 뺀 인자 전부. */
  argv: string[];
  /** 옵션이 아닌 인자. */
  args: string[];
  has(key: string): boolean;
  /** 같은 옵션을 여러 번 주면 마지막 값. */
  value(key: string): string | undefined;
  values(key: string): string[];
  fs: ShellFs;
  /** `~` 가 가리키는 기본 마운트 루트. */
  home?: CfsPath;
  /** 마운트와 팀 관리. 로그인한 사용자가 없는 실행에는 없다. */
  control?: Control;
  /** 구문 트리가 `if` 의 본문을 따로 가진 경우. 조건에 맞는 쪽을 골라 부른다. */
  branches?: { then(): Promise<number>; else?(): Promise<number> };
  /** 바꾸면 뒤 명령에 이어진다(`cd`). 파이프 안에서는 그 명령에만 남는다. */
  state: ShellState;
  /** 확장이 끝난 인자를 경로로 읽는다. */
  resolve(arg: string): CfsPath;
  /**
   * 와일드카드를 맞춘다. 맞는 것이 없으면 arg 하나다. cmd 와 PowerShell 은 따옴표 안의 와일드카드도
   * 명령이 푸니(`del "a b\\*.txt"`), 경로를 받는 명령은 두 방언에서 인자를 이것에 통과시킨다.
   */
  glob(arg: string): Promise<string[]>;
  /** 에러를 방언 문구로 stderr 에 쓴다. 여러 파일 가운데 하나가 실패해도 이어갈 때 쓴다. */
  report(error: unknown, path?: string): void;
  /** 지금 방언에 등록한 명령 이름. */
  names(): string[];
  /** 등록된 명령을 확장 없이 부른다(`xargs`, `find -exec`). */
  run(argv: string[], streams?: Partial<Streams> & { cwd?: CfsPath }): Promise<number>;
  /** 명령줄 글자를 지금 방언으로 해석해 돌린다(sed 의 `e`). */
  script(source: string, streams?: Partial<Streams>): Promise<number>;
}

export class UsageError extends Error {}

/** PowerShell 기본 별칭(`명령어-목록` 표). 명령은 정식 이름만 등록해도 별칭으로 불린다. */
const ALIASES: Record<string, string> = Object.fromEntries(
  Object.entries({
    "Get-Location": "gl pwd",
    "Set-Location": "cd sl chdir",
    "Push-Location": "pushd",
    "Pop-Location": "popd",
    "Get-ChildItem": "ls dir gci",
    "Get-Item": "gi",
    "Get-ItemProperty": "gp",
    "Resolve-Path": "rvpa",
    "Get-Content": "gc cat type",
    "Set-Content": "sc",
    "Add-Content": "ac",
    "Measure-Object": "measure",
    "Select-String": "sls",
    "Compare-Object": "compare diff",
    "Format-Hex": "fhx",
    "Sort-Object": "sort",
    "Select-Object": "select",
    "Where-Object": "where ?",
    "ForEach-Object": "foreach %",
    "Group-Object": "group",
    "Tee-Object": "tee",
    "Write-Output": "echo write",
    "New-Item": "ni",
    "Remove-Item": "rm del erase ri rmdir rd",
    "Copy-Item": "cp copy cpi",
    "Move-Item": "mv move mi",
    "Rename-Item": "ren rni",
    "Get-PSDrive": "gdr",
    "New-PSDrive": "ndr mount",
    "Remove-PSDrive": "rdr",
  }).flatMap(([cmdlet, aliases]) => aliases.split(" ").map((alias) => [alias, cmdlet])),
);

export class CommandRegistry {
  private readonly tables: Record<Dialect, Map<string, CommandSpec>> = {
    posix: new Map(),
    cmd: new Map(),
    powershell: new Map(),
  };

  register(spec: CommandSpec): void {
    for (const [dialect, names] of Object.entries(spec.names) as [Dialect, string[]][]) {
      for (const name of names) {
        const key = fold(name, dialect);
        if (this.tables[dialect].has(key)) throw new Error(`command already registered: ${dialect} ${name}`);
        this.tables[dialect].set(key, spec);
      }
    }
  }

  /** 그 방언에 등록한 이름. cmd 와 PowerShell 은 소문자다. */
  names(dialect: Dialect): string[] {
    return [...this.tables[dialect].keys()];
  }

  lookup(name: string, dialect: Dialect): CommandSpec | undefined {
    const direct = this.tables[dialect].get(fold(name, dialect));
    if (direct || dialect !== "powershell") return direct;
    const cmdlet = ALIASES[name.toLowerCase()];
    return cmdlet === undefined ? undefined : this.tables[dialect].get(cmdlet.toLowerCase());
  }
}

/** cmd 와 PowerShell 은 대소문자를 가리지 않는다. */
const fold = (name: string, dialect: Dialect) => (dialect === "posix" ? name : name.toLowerCase());

export interface Parsed {
  args: string[];
  options: Map<string, string[]>;
}

const USAGE = {
  posix: {
    missing: (flag: string) => `option requires an argument: ${flag}`,
    unknown: (flag: string) => `unrecognized option '${flag}'`,
    extra: (flag: string) => `option '${flag}' doesn't allow an argument`,
  },
  cmd: {
    missing: (flag: string) => `Required parameter missing - "${flag}".`,
    unknown: (flag: string) => `Invalid switch - "${flag}".`,
    extra: (flag: string) => `Invalid switch - "${flag}".`,
  },
  powershell: {
    missing: (flag: string) => `Missing an argument for parameter '${flag.slice(1)}'.`,
    unknown: (flag: string) => `A parameter cannot be found that matches parameter name '${flag.slice(1)}'.`,
    extra: (flag: string) => `Cannot convert the value given to the switch parameter '${flag.slice(1)}'.`,
  },
};

/** PowerShell 은 겹치지 않으면 옵션 이름을 줄여 쓸 수 있다(`-rec`). */
function matchOptions(spec: CommandSpec, flag: string, dialect: Dialect): OptionSpec[] {
  const exact: OptionSpec[] = [];
  const partial: OptionSpec[] = [];
  const wanted = fold(flag, dialect);
  for (const option of spec.options ?? []) {
    const names = (option[dialect] ?? []).map((name) => fold(name, dialect));
    if (names.includes(wanted)) exact.push(option);
    else if (dialect === "powershell" && names.some((name) => name.startsWith(wanted))) partial.push(option);
  }
  return exact.length > 0 ? exact : partial;
}

/** 다음 인자를 값으로 가져가는 옵션인지. PowerShell 의 값(`-Filter *.md`)은 와일드카드를 맞추지 않는다. */
export function takesValue(spec: CommandSpec, arg: string, dialect: Dialect): boolean {
  if (spec.raw || !arg.startsWith("-") || arg.includes(":")) return false;
  const matches = matchOptions(spec, arg, dialect);
  return matches.length === 1 && matches[0]!.value === true;
}

/** joined 는 앞 인자와 `,` 로 이어진 argv 의 자리다(`-Property Name, Length`). */
export function parseOptions(
  spec: CommandSpec,
  argv: readonly string[],
  dialect: Dialect,
  joined?: ReadonlySet<number>,
): Parsed {
  const parsed: Parsed = { args: [], options: new Map() };
  if (spec.raw) {
    parsed.args = [...argv];
    return parsed;
  }
  const set = (option: OptionSpec, value: string) => {
    parsed.options.set(option.key, [...(parsed.options.get(option.key) ?? []), value]);
  };

  const find = (flag: string): OptionSpec | undefined => {
    const matches = matchOptions(spec, flag, dialect);
    if (matches.length > 1 && dialect === "powershell") {
      throw new UsageError(`Parameter cannot be processed because the parameter name '${flag.slice(1)}' is ambiguous.`);
    }
    return matches.at(-1);
  };
  const usage = USAGE[dialect];

  let ended = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = (flag: string): string => {
      const value = argv[++i];
      if (value === undefined) throw new UsageError(usage.missing(flag));
      return value;
    };
    const prefix = dialect === "cmd" ? "/" : "-";
    if (ended || arg.length < 2 || !arg.startsWith(prefix) || (dialect === "powershell" && /^-\.?\d/.test(arg))) {
      parsed.args.push(arg);
    } else if (dialect === "posix" && arg === "--") {
      ended = true;
    } else if (dialect === "posix" && !arg.startsWith("--")) {
      // `-rf`, `-n5`, `-n 5`
      for (let j = 1; j < arg.length; j++) {
        const flag = `-${arg[j]}`;
        const option = find(flag);
        if (!option) throw new UsageError(`invalid option -- '${arg[j]}'`);
        if (!option.value) {
          set(option, "");
          continue;
        }
        set(option, arg.slice(j + 1) || next(flag));
        break;
      }
    } else {
      // `--name=값`, `/a:값`, `-Path:값`
      const separator = arg.indexOf(dialect === "posix" ? "=" : ":");
      const flag = separator < 0 ? arg : arg.slice(0, separator);
      const inline = separator < 0 ? undefined : arg.slice(separator + 1);
      const option = find(flag);
      if (!option) {
        // `/s/b` 는 스위치를 붙여 쓴 것이다.
        const glued = dialect === "cmd" ? arg.split(/(?=\/)/).map((f) => find(f)) : [];
        if (glued.length > 1 && glued.every((o) => o && !o.value)) for (const o of glued) set(o!, "");
        // cmd 에서 `/g/폴더` 는 스위치가 아니라 경로다.
        else if (dialect === "cmd" && arg.indexOf("/", 1) >= 0) parsed.args.push(arg);
        else throw new UsageError(usage.unknown(flag));
      } else if (option.value) {
        set(option, inline ?? next(flag));
        while (joined?.has(i + 1)) set(option, argv[++i]!);
      } else if (dialect === "powershell" && inline !== undefined) {
        // `-Recurse:$false`
        if (!/^(true|false)$/i.test(inline)) throw new UsageError(usage.extra(flag));
        if (inline.toLowerCase() === "true") set(option, "");
      } else {
        if (inline !== undefined) throw new UsageError(usage.extra(flag));
        set(option, "");
      }
    }
  }
  return parsed;
}
