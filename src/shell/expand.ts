// 단어 확장. 변수와 `~` 를 풀고, 따옴표 밖 변수 값은 공백에서 나눈 뒤 와일드카드를 맞춘다.
// cmd 와 PowerShell 은 `~` 를 경로 해석에 맡기고, PowerShell 은 변수 값을 나누지 않는다.

import type { Dialect } from "../vfs/errors.js";
import { formatPath, type CfsPath } from "../vfs/path.js";
import type { Word } from "./ast.js";
import type { ShellFs } from "./fs.js";
import { escapeGlob, expandGlob } from "./glob.js";
import type { ShellState } from "./registry.js";

export interface ExpandContext {
  dialect: Dialect;
  state: ShellState;
  home?: CfsPath;
  fs: ShellFs;
  resolve(path: string): CfsPath;
}

type VariableContext = Pick<ExpandContext, "dialect" | "state" | "home">;

/** 대소문자를 가리지 않고 찾는다(cmd, PowerShell). */
function findVariable(state: ShellState, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of state.vars) if (key.toLowerCase() === lower) return value;
  return undefined;
}

/** undefined 는 인자를 남기지 않는 값(`$null`)이다. */
function variableValue(name: string, context: VariableContext): string | undefined {
  const { dialect, state, home } = context;
  if (dialect === "posix") {
    if (name === "?") return String(state.status);
    const value = state.vars.get(name);
    if (value !== undefined) return value;
    if (name === "PWD") return formatPath(state.cwd);
    if (name === "HOME" && home) return formatPath(home);
    return "";
  }

  const lower = name.toLowerCase();
  const shownHome = home && formatPath(home, dialect);
  if (dialect === "cmd") {
    const value = findVariable(state, name);
    if (value !== undefined) return value;
    if (lower === "cd") return formatPath(state.cwd, dialect);
    if (lower === "errorlevel") return String(state.status);
    if (lower === "userprofile" && shownHome) return shownHome;
    // cmd 는 없는 변수를 적은 그대로 둔다.
    return `%${name}%`;
  }

  if (lower.startsWith("env:")) {
    const key = lower.slice(4);
    return findVariable(state, key) ?? ((key === "home" || key === "userprofile") && shownHome ? shownHome : undefined);
  }
  if (lower === "true") return "True";
  if (lower === "false") return "False";
  if (lower === "null") return undefined;
  if (lower === "?") return state.status === 0 ? "True" : "False";
  if (lower === "lastexitcode") return String(state.status);
  const value = state.vars.get(`ps:${lower}`);
  if (value !== undefined) return value;
  if (lower === "pwd") return formatPath(state.cwd, dialect);
  if (lower === "home") return shownHome;
  return undefined;
}

export const lookupVariable = (name: string, context: VariableContext): string => variableValue(name, context) ?? "";

/** 따옴표 밖의 맨 앞 `~` 를 홈으로 바꾼다. 기본 마운트가 없으면 그대로 둔다. */
function tilde(word: Word, context: ExpandContext): Word {
  const head = word[0];
  if (context.dialect !== "posix" || head?.kind !== "text" || head.quoted) return word;
  const alone = head.value === "~" && word.length === 1;
  if (!alone && !head.value.startsWith("~/")) return word;
  const home = context.state.vars.get("HOME") ?? (context.home ? formatPath(context.home) : undefined);
  if (home === undefined) return word;
  const rest = head.value.slice(1);
  const base = rest.startsWith("/") ? home.replace(/\/$/, "") : home;
  return [{ kind: "text", value: base, quoted: true }, { kind: "text", value: rest, quoted: false }, ...word.slice(1)];
}

/** 대입 값과 비슷하게 나누지도 맞추지도 않는 확장. */
export function expandValue(word: Word, context: ExpandContext): string {
  return tilde(word, context)
    .map((part) => (part.kind === "text" ? part.value : lookupVariable(part.name, context)))
    .join("");
}

/** glob 이 false 면 와일드카드를 맞추지 않는다(패턴을 인자로 받는 명령). */
export async function expandWord(word: Word, context: ExpandContext, glob = true): Promise<string[]> {
  // 필드마다 적은 글자와 glob 패턴(따옴표 글자는 `\` 표시)을 모은다. undefined 는 아직 필드가 없는 상태다.
  const windows = context.dialect !== "posix";
  const fields: { text: string; pattern: string }[] = [];
  let field: { text: string; pattern: string } | undefined;
  const push = (text: string, quoted: boolean) => {
    field ??= { text: "", pattern: "" };
    field.text += text;
    // cmd 와 PowerShell 의 `\` 는 이스케이프가 아니라 구분자다.
    const separated = windows ? text.replaceAll("\\", "/") : text;
    field.pattern += quoted ? escapeGlob(separated) : separated.replaceAll("\\", "\\\\");
  };
  const cut = () => {
    if (field !== undefined) fields.push(field);
    field = undefined;
  };

  for (const part of tilde(word, context)) {
    if (part.kind === "text") {
      push(part.value, part.quoted);
      continue;
    }
    const value = variableValue(part.name, context);
    if (part.quoted) {
      push(value ?? "", true);
    } else if (context.dialect === "powershell") {
      if (value !== undefined) push(value, false);
    } else {
      for (const [i, piece] of (value ?? "").split(/[ \t\n]+/).entries()) {
        if (i > 0) cut();
        if (piece !== "") push(piece, false);
      }
    }
  }
  cut();

  const out: string[] = [];
  for (const { text, pattern } of fields) {
    if (glob) out.push(...(await globText(text, pattern, context)));
    else out.push(text);
  }
  return out;
}

/** 맞는 것이 없으면 적은 글자 그대로다. */
export async function globText(
  text: string,
  pattern: string,
  context: Pick<ExpandContext, "dialect" | "fs" | "resolve">,
): Promise<string[]> {
  const windows = context.dialect !== "posix";
  const matches = await expandGlob(pattern, context.fs, context.resolve, windows);
  if (matches === undefined) return [text];
  return windows && text.includes("\\") ? matches.map((m) => m.replaceAll("/", "\\")) : matches;
}
