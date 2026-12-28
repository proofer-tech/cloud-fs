// 명령 등록. 구현 하나를 방언별 이름과 옵션이 공유한다. 구현은 `src/commands/` 에 둔다.

import type { Dialect } from "../vfs/errors.js";
import type { CfsPath } from "../vfs/path.js";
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
  /** exit code 를 돌려준다. VfsError 는 던지면 해석기가 stderr 와 exit 1 로 바꾼다. */
  run(call: Invocation): Promise<number>;
}

export interface ShellState {
  cwd: CfsPath;
  dirStack: CfsPath[];
  vars: Map<string, string>;
  /** `$?` */
  status: number;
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
  /** 바꾸면 뒤 명령에 이어진다(`cd`). 파이프 안에서는 그 명령에만 남는다. */
  state: ShellState;
  /** 확장이 끝난 인자를 경로로 읽는다. */
  resolve(arg: string): CfsPath;
  /** 에러를 방언 문구로 stderr 에 쓴다. 여러 파일 가운데 하나가 실패해도 이어갈 때 쓴다. */
  report(error: unknown, path?: string): void;
  /** 등록된 명령을 확장 없이 부른다(`xargs`, `find -exec`). */
  run(argv: string[], streams?: Partial<Streams>): Promise<number>;
}

export class UsageError extends Error {}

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

  lookup(name: string, dialect: Dialect): CommandSpec | undefined {
    return this.tables[dialect].get(fold(name, dialect));
  }
}

/** cmd 와 PowerShell 은 대소문자를 가리지 않는다. */
const fold = (name: string, dialect: Dialect) => (dialect === "posix" ? name : name.toLowerCase());

export interface Parsed {
  args: string[];
  options: Map<string, string[]>;
}

export function parseOptions(spec: CommandSpec, argv: readonly string[], dialect: Dialect): Parsed {
  const parsed: Parsed = { args: [], options: new Map() };
  if (spec.raw) {
    parsed.args = [...argv];
    return parsed;
  }
  const known = new Map<string, OptionSpec>();
  for (const option of spec.options ?? []) {
    for (const flag of option[dialect] ?? []) known.set(fold(flag, dialect), option);
  }
  const set = (option: OptionSpec, value: string) => {
    parsed.options.set(option.key, [...(parsed.options.get(option.key) ?? []), value]);
  };

  let ended = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = (flag: string): string => {
      const value = argv[++i];
      if (value === undefined) throw new UsageError(`option requires an argument: ${flag}`);
      return value;
    };
    const prefix = dialect === "cmd" ? "/" : "-";
    if (ended || arg.length < 2 || !arg.startsWith(prefix)) {
      parsed.args.push(arg);
    } else if (dialect === "posix" && arg === "--") {
      ended = true;
    } else if (dialect === "posix" && !arg.startsWith("--")) {
      // `-rf`, `-n5`, `-n 5`
      for (let j = 1; j < arg.length; j++) {
        const flag = `-${arg[j]}`;
        const option = known.get(flag);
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
      const option = known.get(fold(flag, dialect));
      if (!option) {
        // cmd 에서 `/g/폴더` 는 스위치가 아니라 경로다.
        if (dialect === "cmd" && arg.indexOf("/", 1) >= 0) parsed.args.push(arg);
        else throw new UsageError(`unrecognized option '${arg}'`);
      } else if (option.value) {
        set(option, inline ?? next(flag));
      } else {
        if (inline !== undefined) throw new UsageError(`option '${flag}' doesn't allow an argument`);
        set(option, "");
      }
    }
  }
  return parsed;
}
