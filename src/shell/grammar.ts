// 세 방언 파서가 함께 쓰는 문법. 방언 파서는 글자를 토큰으로만 나눈다.

import { ShellSyntaxError, type AndOr, type Pipeline, type Redirect, type Script, type SimpleCommand, type Word } from "./ast.js";

export type Operator = "|" | "||" | "&&" | ";" | "&" | "\n" | "<" | ">" | ">>" | ">&" | "(" | ")";

export type Token =
  /** joined 는 앞 단어와 `,` 로 이어졌다는 뜻이다(PowerShell 배열 인자). */
  | { type: "word"; word: Word; joined?: boolean }
  /** fd `*` 는 PowerShell 의 `*>` 다. */
  | { type: "op"; op: Operator; fd?: number | "*" }
  /** PowerShell 의 괄호 식 하나. */
  | { type: "expression"; expression: NonNullable<SimpleCommand["expression"]> };

/**
 * 명령 안의 단어 자리에서 방언 고유 문법(대입, 예약어)을 먼저 본다.
 * 가져간 만큼 뒤의 위치를, 아니면 at 을 그대로 돌려준다.
 */
export type HeadRule = (tokens: Token[], at: number, command: SimpleCommand) => number;

export const unsupported = (what: string) => new ShellSyntaxError(`syntax not supported: ${what}`);

/** 따옴표도 변수도 없는 단어면 그 글자. */
export function literalOf(word: Word): string | undefined {
  const only = word.length === 1 ? word[0]! : undefined;
  return only?.kind === "text" && !only.quoted ? only.value : undefined;
}

export function parseTokens(tokens: Token[], head?: HeadRule): Script {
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

  const redirect = (op: Operator, fd: number | "*" | undefined): Redirect[] => {
    const target = tokens[at];
    if (target?.type !== "word") throw near();
    at++;
    if (fd === "*") {
      if (op !== ">" && op !== ">>") throw unsupported(`*${op}`);
      return [...file(1, op, target.word), { kind: "dup", fd: 2, to: 1 }];
    }
    const n = fd ?? (op === "<" ? 0 : 1);
    if (op === "<") {
      if (n !== 0) throw unsupported(`${n}<`);
      return [{ kind: "file", fd: 0, mode: "read", target: target.word }];
    }
    if (n !== 1 && n !== 2) throw unsupported(`${n}${op}`);
    if (op === ">&") {
      const to = literalOf(target.word);
      if (to !== "1" && to !== "2") throw unsupported(">& (only 1 or 2)");
      return [{ kind: "dup", fd: n, to: Number(to) as 1 | 2 }];
    }
    return file(n, op, target.word);
  };
  const file = (fd: 1 | 2, op: Operator, target: Word): Redirect[] => [
    { kind: "file", fd, mode: op === ">>" ? "append" : "write", target },
  ];

  const command = (): SimpleCommand => {
    const result: SimpleCommand = { assignments: [], words: [], redirects: [] };
    for (;;) {
      const token = tokens[at];
      // 닫은 블록이나 `if`, 괄호 식 뒤에는 리다이렉트만 올 수 있다.
      if (token?.type === "word" && (result.block || result.branch || result.expression)) throw near();
      if (token?.type === "expression") {
        if (result.expression || result.assignments.length + result.words.length + result.redirects.length > 0) throw near();
        at++;
        result.expression = token.expression;
        continue;
      }
      if (token?.type === "op" && token.op === "(" && result.words.length === 0 && !result.loop && !result.block) {
        at++;
        result.block = list();
        if (peekOp() !== ")" || result.block.length === 0) throw near();
        at++;
      } else if (token?.type === "word") {
        const next = head?.(tokens, at, result) ?? at;
        if (next !== at) {
          at = next;
          continue;
        }
        at++;
        if (token.joined) (result.joined ??= new Set()).add(result.words.length);
        result.words.push(token.word);
      } else if (token?.type === "op" && (token.op === "<" || token.op === ">" || token.op === ">>" || token.op === ">&")) {
        at++;
        result.redirects.push(...redirect(token.op, token.fd));
      } else {
        break;
      }
    }
    if (!result.loop && !result.block && !result.expression && result.assignments.length + result.words.length + result.redirects.length === 0) throw near();
    return result;
  };

  const pipeline = (): Pipeline => {
    const commands = [command()];
    while (peekOp() === "|") {
      at++;
      skipNewlines();
      const next = command();
      if (next.expression) throw new ShellSyntaxError("Expressions are only allowed as the first element of a pipeline.");
      commands.push(next);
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

  /** 끝이나 `)` 앞까지. */
  const list = (): Script => {
    const script: Script = [];
    skipNewlines();
    while (at < tokens.length && peekOp() !== ")") {
      script.push(andOr());
      if (at >= tokens.length || peekOp() === ")") break;
      // `&` 토큰은 cmd 만 만든다.
      if (peekOp() !== ";" && peekOp() !== "&" && peekOp() !== "\n") throw near();
      at++;
      skipNewlines();
    }
    return script;
  };

  const script = list();
  if (at < tokens.length) throw near();
  return script;
}
