// cmd 방언 파서. `^` 가 이스케이프, `&` 가 이어 실행, `%VAR%` 가 변수다.

import type { Script, Word } from "./ast.js";
import { parseTokens, unsupported, type Operator, type Token } from "./grammar.js";

const VARIABLE = /^%([A-Za-z_][A-Za-z0-9_()]*)%/;

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let word: Word | undefined;
  let quoted = false;
  let i = 0;

  const text = (value: string, literal = quoted) => {
    word ??= [];
    const last = word.at(-1);
    if (last?.kind === "text" && last.quoted === literal) last.value += value;
    else word.push({ kind: "text", value, quoted: literal });
  };
  const flush = () => {
    if (word) tokens.push({ type: "word", word });
    word = undefined;
  };
  const operator = (op: Operator, length: number) => {
    let fd: number | undefined;
    const only = word?.length === 1 ? word[0]! : undefined;
    if (/^[<>]/.test(op) && only?.kind === "text" && !only.quoted && /^\d$/.test(only.value)) {
      fd = Number(only.value);
      word = undefined;
    }
    flush();
    tokens.push({ type: "op", op, ...(fd === undefined ? {} : { fd }) });
    i += length;
  };
  /** 명령 이름이 올 자리인지. 다른 자리의 괄호는 파일 이름이다(`보고서 (1).md`). */
  const atCommand = () => {
    const last = tokens.at(-1);
    return !word && (last === undefined || (last.type === "op" && !/^[<>]/.test(last.op)));
  };

  /** `echo` 는 따옴표를 글자 그대로 낸다(`echo {"a":1} > f`). */
  const inEcho = () => {
    const words: string[] = [];
    for (let at = tokens.length - 1; at >= 0; at--) {
      const token = tokens[at]!;
      if (token.type === "op") {
        if (!/^[<>]/.test(token.op)) break;
      } else words.unshift((token.word[0]?.kind === "text" ? token.word[0].value : "").toLowerCase());
    }
    const echo = (w: string | undefined) => w === "echo" || w === "echo." || w === "echo(";
    return echo(words[0]) || (words[0] === "if" && words.some(echo));
  };

  while (i < source.length) {
    const c = source[i]!;
    const two = source.slice(i, i + 2);
    const variable = c === "%" ? VARIABLE.exec(source.slice(i)) : null;
    if (variable) {
      (word ??= []).push({ kind: "var", name: variable[1]!, quoted });
      i += variable[0].length;
    } else if (c === "\n") {
      quoted = false;
      operator("\n", 1);
    } else if (c === '"') {
      const keep = inEcho();
      quoted = !quoted;
      text(keep ? '"' : "", true);
      i++;
    } else if (quoted) {
      text(c);
      i++;
    } else if (c === " " || c === "\t" || c === "\r") {
      flush();
      i++;
    } else if (c === "^") {
      const next = source[i + 1];
      if (next !== undefined && next !== "\n") text(next, true);
      i += 2;
    } else if (two === "&&" || two === "||" || two === ">>" || two === ">&") {
      operator(two, 2);
    } else if (c === "&" || c === "|" || c === "<" || c === ">") {
      operator(c, 1);
    } else if (c === "(" && atCommand()) {
      throw unsupported("( )");
    } else {
      // `[ ]` 는 cmd 의 와일드카드가 아니다.
      text(c, c === "[" || c === "]");
      i++;
    }
  }
  flush();
  return tokens;
}

export const parseCmd = (source: string): Script => parseTokens(tokenize(source));
