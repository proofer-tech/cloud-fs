// 단어 확장. 변수와 `~` 를 풀고, 따옴표 밖 변수 값은 공백에서 나눈 뒤 와일드카드를 맞춘다.

import { formatPath, type CfsPath } from "../vfs/path.js";
import type { Word } from "./ast.js";
import type { ShellFs } from "./fs.js";
import { escapeGlob, expandGlob } from "./glob.js";
import type { ShellState } from "./registry.js";

export interface ExpandContext {
  state: ShellState;
  home?: CfsPath;
  fs: ShellFs;
  resolve(path: string): CfsPath;
}

export function lookupVariable(name: string, context: Pick<ExpandContext, "state" | "home">): string {
  const { state, home } = context;
  if (name === "?") return String(state.status);
  const value = state.vars.get(name);
  if (value !== undefined) return value;
  if (name === "PWD") return formatPath(state.cwd);
  if (name === "HOME" && home) return formatPath(home);
  return "";
}

/** 따옴표 밖의 맨 앞 `~` 를 홈으로 바꾼다. 기본 마운트가 없으면 그대로 둔다. */
function tilde(word: Word, context: ExpandContext): Word {
  const head = word[0];
  if (head?.kind !== "text" || head.quoted) return word;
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

export async function expandWord(word: Word, context: ExpandContext): Promise<string[]> {
  // 필드마다 glob 패턴(따옴표 글자는 `\` 표시)을 모은다. undefined 는 아직 필드가 없는 상태다.
  const fields: string[] = [];
  let field: string | undefined;
  const push = (text: string) => (field = (field ?? "") + text);
  const cut = () => {
    if (field !== undefined) fields.push(field);
    field = undefined;
  };

  for (const part of tilde(word, context)) {
    if (part.kind === "text") {
      push(part.quoted ? escapeGlob(part.value) : part.value.replaceAll("\\", "\\\\"));
    } else if (part.quoted) {
      push(escapeGlob(lookupVariable(part.name, context)));
    } else {
      const pieces = lookupVariable(part.name, context).split(/[ \t\n]+/);
      for (const [i, piece] of pieces.entries()) {
        if (i > 0) cut();
        if (piece !== "") push(piece.replaceAll("\\", "\\\\"));
      }
    }
  }
  cut();

  const out: string[] = [];
  for (const pattern of fields) out.push(...(await expandGlob(pattern, context.fs, context.resolve)));
  return out;
}
