// exec 가 줄을 서지 않아도 되는 명령인지 미리 가린다. 같은 세션의 호출은 순서대로 처리하는데
// (결정이력 2026-12-23), 읽기만 하는 호출까지 긴 쓰기 뒤에서 기다리면 클라이언트가 먼저 끊는다.
// 확실히 읽기만 하는 꼴만 true 다. 모르는 것은 전부 false 로 두어 줄을 서게 한다.

import type { Dialect } from "../vfs/errors.js";
import type { Script, SimpleCommand, Word } from "./ast.js";
import { detectDialect } from "./detect.js";
import type { CommandRegistry, CommandSpec } from "./registry.js";

/** 파일도 위치도 워크스페이스도 바꾸지 않는 명령. 옵션에 따라 쓰는 것은 아래 CHECKS 가 더 본다. */
const READ_ONLY: Record<Dialect, string[]> = {
  posix: [
    "basename", "cat", "cfs", "cksum", "cut", "df", "dir", "dirname", "echo", "egrep", "fgrep", "find", "findmnt",
    "getfacl", "grep", "head", "locate", "ls", "md5sum", "mount", "printf", "pwd", "readlink", "realpath",
    "sha1sum", "sha256sum", "sha384sum", "sha512sum", "sort", "stat", "tac", "tail", "test", "tr", "tree", "uniq",
    "vdir", "wc", "whereis",
  ],
  cmd: ["cfs", "dir", "echo", "find", "findstr", "more", "sort", "tree", "type", "where"],
  powershell: [
    "cfs", "get-acl", "get-childitem", "get-content", "get-filehash", "get-item", "get-itemproperty", "get-location",
    "get-psdrive", "join-path", "measure-object", "out-null", "resolve-path", "select-object", "select-string",
    "sort-object", "split-path", "test-path", "where-object", "write-output",
  ],
};

/** 읽기만 하는 `cfs` 하위 명령. `ws`, `team` 은 `ls` 일 때만이다. */
const CFS_READ = new Set([
  "help", "--help", "ontology", "search", "text", "url", "stat", "readdir", "read", "readlink", "versions", "changes",
  "quota", "trash", "trash_list",
]);

/** GNU find 에서 파일을 지우거나, 다른 명령을 돌리거나, 파일에 쓰는 식. */
const FIND_WRITES = /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/;

type Check = (args: (string | undefined)[], dialect: Dialect) => boolean;

/** 인자에 따라 쓰는 명령. undefined 는 변수가 든 인자라 알 수 없다는 뜻이다. */
const CHECKS: Record<string, Check> = {
  cfs: ([verb, sub]) =>
    verb !== undefined && (CFS_READ.has(verb) || ((verb === "ws" || verb === "team") && sub === "ls")),
  find: (args, dialect) => dialect !== "posix" || args.every((a) => a !== undefined && !FIND_WRITES.test(a)),
  // `sort -o 파일`, cmd 의 `sort /o 파일`
  sort: (args) => args.every((a) => a !== undefined && !/^(-o|--output(=.*)?|-[a-z]*o.*|\/o)$/i.test(a)),
  // 인자 없는 `mount` 만 표를 보여 준다.
  mount: (args) => args.length === 0,
};

export function isReadOnly(source: string, shell: Dialect | "auto", registry: CommandRegistry, parse: (dialect: Dialect, source: string) => Script): boolean {
  const dialect = shell === "auto" ? detectDialect(source) : shell;
  let script: Script;
  try {
    script = parse(dialect, source);
  } catch {
    return false;
  }
  const allowed = new Map<CommandSpec, string>();
  for (const name of READ_ONLY[dialect]) {
    const spec = registry.lookup(name, dialect);
    if (spec) allowed.set(spec, name.toLowerCase());
  }
  return script.length > 0 && scriptReadOnly(script, dialect, registry, allowed);
}

function scriptReadOnly(script: Script, dialect: Dialect, registry: CommandRegistry, allowed: Map<CommandSpec, string>): boolean {
  return script.every((andOr) =>
    [andOr.first, ...andOr.rest.map((r) => r.pipeline)].every((pipeline) =>
      pipeline.every((command) => commandReadOnly(command, dialect, registry, allowed)),
    ),
  );
}

function commandReadOnly(command: SimpleCommand, dialect: Dialect, registry: CommandRegistry, allowed: Map<CommandSpec, string>): boolean {
  // 파일로 내보내는 리다이렉트는 쓰기다. `2>&1` 과 `< 파일` 은 괜찮다.
  if (command.redirects.some((r) => r.kind === "file" && r.mode !== "read" && !discards(r.target))) return false;
  const inner = (s: Script) => scriptReadOnly(s, dialect, registry, allowed);
  if (command.loop) return inner(command.loop.body);
  if (command.block) return inner(command.block);
  if (command.expression) return inner(command.expression.source);
  if (command.branch) return inner(command.branch.then) && (!command.branch.else || inner(command.branch.else));
  // `A=1` 만 있는 줄은 그 실행 안의 변수라 저장되지 않는다.
  if (command.words.length === 0) return true;

  const name = text(command.words[0]!);
  if (name === undefined) return false;
  const spec = registry.lookup(name, dialect);
  const base = spec && allowed.get(spec);
  if (!base) return false;
  const check = CHECKS[base];
  return !check || check(command.words.slice(1).map(text), dialect);
}

/** 변수가 없는 단어의 글자. 따옴표는 벗긴다. */
function text(word: Word): string | undefined {
  let value = "";
  for (const part of word) {
    if (part.kind !== "text") return undefined;
    value += part.value;
  }
  return value;
}

const discards = (target: Word) => {
  const to = text(target)?.toLowerCase();
  return to === "/dev/null" || to === "nul" || to === "nul:";
};
