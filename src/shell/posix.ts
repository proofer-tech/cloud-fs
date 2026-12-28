// posix 방언 파서. 지원하지 않는 문법은 글자 그대로 넘기지 않고 구문 에러로 거절해
// 일부만 실행되는 일이 없게 한다.

import { ShellSyntaxError, type Script, type Word } from "./ast.js";
import { literalOf, parseTokens, unsupported, type Token } from "./grammar.js";

const RESERVED = new Set("if then else elif fi for while until do done case esac function select { } ! [[".split(" "));
const NAME = /^[A-Za-z_][A-Za-z0-9_]*/;

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let word: Word | undefined;
  let i = 0;

  const text = (value: string, quoted: boolean) => {
    word ??= [];
    const last = word.at(-1);
    if (last?.kind === "text" && last.quoted === quoted) last.value += value;
    else word.push({ kind: "text", value, quoted });
  };
  const flush = () => {
    if (word) tokens.push({ type: "word", word });
    word = undefined;
  };
  const operator = (op: Extract<Token, { type: "op" }>["op"], length: number) => {
    let fd: number | undefined;
    const only = word?.length === 1 ? word[0]! : undefined;
    // `2>` 처럼 따옴표 없는 숫자가 붙어 있으면 그 fd 를 다룬다.
    if (/^[<>]/.test(op) && only?.kind === "text" && !only.quoted && /^\d+$/.test(only.value)) {
      fd = Number(only.value);
      word = undefined;
    }
    flush();
    tokens.push({ type: "op", op, ...(fd === undefined ? {} : { fd }) });
    i += length;
  };

  /** `$` 자리에서 변수를 읽는다. 변수 꼴이 아니면 `$` 글자다. */
  const variable = (quoted: boolean) => {
    const rest = source.slice(i + 1);
    let name: string | undefined;
    if (rest.startsWith("(")) throw unsupported("$( )");
    const special = /^[@*#$!-]/.exec(rest);
    if (special) throw unsupported(`$${special[0]}`);
    if (rest.startsWith("{")) {
      const braced = /^\{([A-Za-z_][A-Za-z0-9_]*|[0-9?])\}/.exec(rest);
      if (!braced) throw unsupported("${ } with operators");
      name = braced[1]!;
      i += braced[0].length + 1;
    } else {
      name = NAME.exec(rest)?.[0] ?? /^[0-9?]/.exec(rest)?.[0];
      if (name === undefined) {
        if (!quoted && /^['"]/.test(rest)) throw unsupported("$' ' and $\" \"");
        text("$", quoted);
        i++;
        return;
      }
      i += name.length + 1;
    }
    (word ??= []).push({ kind: "var", name, quoted });
  };

  while (i < source.length) {
    const c = source[i]!;
    const two = source.slice(i, i + 2);
    if (c === " " || c === "\t" || c === "\r") {
      flush();
      i++;
    } else if (c === "#" && !word) {
      while (i < source.length && source[i] !== "\n") i++;
    } else if (c === "\\") {
      const next = source[i + 1];
      if (next === undefined) throw new ShellSyntaxError("unexpected end of input after '\\'");
      if (next !== "\n") text(next, true);
      i += 2;
    } else if (c === "'") {
      const end = source.indexOf("'", i + 1);
      if (end < 0) throw new ShellSyntaxError("unterminated quoted string");
      text(source.slice(i + 1, end), true);
      i = end + 1;
    } else if (c === '"') {
      text("", true);
      i++;
      for (;;) {
        const d = source[i];
        if (d === undefined) throw new ShellSyntaxError("unterminated quoted string");
        if (d === '"') break;
        if (d === "`") throw unsupported("` `");
        if (d === "$") variable(true);
        else if (d === "\\" && /^[$`"\\\n]$/.test(source[i + 1] ?? "")) {
          if (source[i + 1] !== "\n") text(source[i + 1]!, true);
          i += 2;
        } else {
          text(d, true);
          i++;
        }
      }
      i++;
    } else if (c === "$") {
      variable(false);
    } else if (c === "`") {
      throw unsupported("` `");
    } else if (c === "(" || c === ")") {
      throw unsupported("( )");
    } else if (two === "&&" || two === "||") {
      operator(two, 2);
    } else if (two === "|&" || two === "&>" || two === "<<" || two === "<>" || two === ">|" || two === ";;" || two === "<&") {
      throw unsupported(two);
    } else if (two === ">>" || two === ">&") {
      operator(two, 2);
    } else if (c === "|" || c === ";" || c === "<" || c === ">" || c === "\n") {
      operator(c, 1);
    } else if (c === "&") {
      throw unsupported("& (background)");
    } else {
      text(c, false);
      i++;
    }
  }
  flush();
  return tokens;
}

export function parsePosix(source: string): Script {
  return parseTokens(tokenize(source), (tokens, at, command) => {
    if (command.words.length > 0) return at;
    const token = tokens[at]!;
    if (token.type !== "word") return at;
    const head = token.word[0];
    const literal = head?.kind === "text" && !head.quoted ? head.value : undefined;
    if (literal === undefined) return at;
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(literal);
    if (assignment) {
      const value: Word = [{ kind: "text", value: assignment[2]!, quoted: false }, ...token.word.slice(1)];
      command.assignments.push({ name: assignment[1]!, value });
      return at + 1;
    }
    const reserved = literalOf(token.word);
    if (reserved !== undefined && RESERVED.has(reserved)) throw unsupported(reserved);
    return at;
  });
}
