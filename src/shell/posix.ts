// posix 방언 파서. 지원하지 않는 문법은 글자 그대로 넘기지 않고 구문 에러로 거절해
// 일부만 실행되는 일이 없게 한다.

import { ShellSyntaxError, type AndOr, type Pipeline, type Redirect, type Script, type SimpleCommand, type Word } from "./ast.js";

type Operator = "|" | "||" | "&&" | ";" | "\n" | "<" | ">" | ">>" | ">&";

type Token = { type: "word"; word: Word } | { type: "op"; op: Operator; fd?: number };

const RESERVED = new Set("if then else elif fi for while until do done case esac function select { } ! [[".split(" "));
const NAME = /^[A-Za-z_][A-Za-z0-9_]*/;

const unsupported = (what: string) => new ShellSyntaxError(`syntax not supported: ${what}`);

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
  const operator = (op: Operator, length: number) => {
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
  const tokens = tokenize(source);
  let at = 0;

  const peekOp = () => {
    const token = tokens[at];
    return token?.type === "op" ? token.op : undefined;
  };
  const skipNewlines = () => {
    while (peekOp() === "\n") at++;
  };
  const near = () => {
    const token = tokens[at];
    const shown = token === undefined || (token.type === "op" && token.op === "\n") ? "newline" : token.type === "op" ? token.op : "word";
    return new ShellSyntaxError(`syntax error near unexpected token '${shown}'`);
  };

  const redirect = (op: Operator, fd: number | undefined): Redirect => {
    const target = tokens[at];
    if (target?.type !== "word") throw near();
    at++;
    const n = fd ?? (op === "<" ? 0 : 1);
    if (op === "<") {
      if (n !== 0) throw unsupported(`${n}<`);
      return { kind: "file", fd: 0, mode: "read", target: target.word };
    }
    if (n !== 1 && n !== 2) throw unsupported(`${n}${op}`);
    if (op === ">&") {
      const only = target.word.length === 1 ? target.word[0]! : undefined;
      if (only?.kind !== "text" || only.quoted || !/^[12]$/.test(only.value)) throw unsupported(">& (only 1 or 2)");
      return { kind: "dup", fd: n, to: Number(only.value) as 1 | 2 };
    }
    return { kind: "file", fd: n, mode: op === ">>" ? "append" : "write", target: target.word };
  };

  const command = (): SimpleCommand => {
    const result: SimpleCommand = { assignments: [], words: [], redirects: [] };
    for (;;) {
      const token = tokens[at];
      if (token?.type === "word") {
        at++;
        const head = token.word[0];
        const literal = head?.kind === "text" && !head.quoted ? head.value : undefined;
        if (result.words.length === 0) {
          const assignment = literal === undefined ? null : /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(literal);
          if (assignment) {
            const value: Word = [{ kind: "text", value: assignment[2]!, quoted: false }, ...token.word.slice(1)];
            result.assignments.push({ name: assignment[1]!, value });
            continue;
          }
          if (literal !== undefined && token.word.length === 1 && RESERVED.has(literal)) throw unsupported(literal);
        }
        result.words.push(token.word);
      } else if (token?.type === "op" && (token.op === "<" || token.op === ">" || token.op === ">>" || token.op === ">&")) {
        at++;
        result.redirects.push(redirect(token.op, token.fd));
      } else {
        break;
      }
    }
    if (result.assignments.length + result.words.length + result.redirects.length === 0) throw near();
    return result;
  };

  const pipeline = (): Pipeline => {
    const commands = [command()];
    while (peekOp() === "|") {
      at++;
      skipNewlines();
      commands.push(command());
    }
    return commands;
  };

  const andOr = (): AndOr => {
    const result: AndOr = { first: pipeline(), rest: [] };
    for (let op = peekOp(); op === "&&" || op === "||"; op = peekOp()) {
      at++;
      skipNewlines();
      result.rest.push({ op, pipeline: pipeline() });
    }
    return result;
  };

  const script: Script = [];
  skipNewlines();
  while (at < tokens.length) {
    script.push(andOr());
    if (at >= tokens.length) break;
    if (peekOp() !== ";" && peekOp() !== "\n") throw near();
    at++;
    skipNewlines();
  }
  return script;
}
