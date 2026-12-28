// PowerShell 방언 파서. 백틱이 이스케이프다. 하위 식, 배열과 해시 표는 받지 않는다.
// 식은 명령 자리의 `( 명령 ) -연산자 값` 만 받는다(`(Get-Content f) -replace 'a','b' | Set-Content f`).
// `{ }` 스크립트 블록은 풀지 않고 글자 그대로 한 인자로 넘긴다(`Where-Object { $_.Length -gt 0 }`).
// 해시 표는 `Select-Object`, `Sort-Object` 의 계산 속성만 같은 식으로 넘긴다.

import { ShellSyntaxError, type Script, type Word } from "./ast.js";
import { literalOf, parseTokens, unsupported, type HeadRule, type Operator, type Token } from "./grammar.js";
import { isOperator, parseOperators } from "./psexpr.js";
import { UsageError } from "./registry.js";

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0" };
const VARIABLE = /^\$(?:\{((?:env:)?\w+)\}|((?:env:)?\w+|\?))/i;
// PowerShell 은 둥근 따옴표도 따옴표로 읽는다.
/** `(Get-Item f).LastWriteTime = 값`. 식 가운데 이 꼴 하나만 받는다(명령어 목록 4절의 시각 갱신). */
const TOUCH =
  /^\(\s*(?:Get-Item|gi)\s+(?:-(?:Literal)?Path\s+)?('[^']*'|"[^"$`]*"|[^\s)'"$`]+)\s*\)\.LastWriteTime[ \t]*=[ \t]*(\(\s*Get-Date\s*\)|Get-Date|(?:\[datetime\])?'[^']*'|"[^"$`]*"|[^\s;|()'"$`]+)(?=\s*(?:$|;|\n|&&|\|\|))/i;
const SINGLE = /['\u2018\u2019]/;
const DOUBLE = /["\u201c\u201d]/;

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let word: Word | undefined;
  let comma = false;
  let i = 0;

  const text = (value: string, quoted: boolean) => {
    word ??= [];
    const last = word.at(-1);
    if (last?.kind === "text" && last.quoted === quoted) last.value += value;
    else word.push({ kind: "text", value, quoted });
  };
  const flush = () => {
    if (!word) return;
    tokens.push({ type: "word", word, ...(comma ? { joined: true } : {}) });
    word = undefined;
    comma = false;
  };
  const operator = (op: Operator, length: number) => {
    let fd: number | "*" | undefined;
    const only = word ? literalOf(word) : undefined;
    if (/^>/.test(op) && only !== undefined && /^(\d|\*)$/.test(only)) {
      fd = only === "*" ? "*" : Number(only);
      word = undefined;
    }
    flush();
    if (comma) throw new ShellSyntaxError("Missing expression after ','.");
    tokens.push({ type: "op", op, ...(fd === undefined ? {} : { fd }) });
    i += length;
  };
  const variable = (quoted: boolean) => {
    const rest = source.slice(i);
    if (rest.startsWith("$(")) throw unsupported("$( )");
    const found = VARIABLE.exec(rest);
    if (!found) {
      text("$", quoted);
      i++;
      return;
    }
    const name = found[1] ?? found[2]!;
    if (name === "_") throw unsupported("$_ outside a script block");
    (word ??= []).push({ kind: "var", name, quoted });
    i += found[0].length;
  };
  /** 백틱 뒤 글자. */
  const escaped = (quoted: boolean) => {
    const next = source[i + 1];
    if (next === undefined) throw new ShellSyntaxError("unexpected end of input after '`'");
    if (next !== "\n") text(ESCAPES[next] ?? next, quoted);
    i += 2;
  };
  const quotedString = (quote: RegExp) => {
    const expands = quote === DOUBLE;
    text("", true);
    i++;
    for (;;) {
      const c = source[i];
      if (c === undefined) throw new ShellSyntaxError("The string is missing the terminator.");
      if (quote.test(c)) {
        // 따옴표를 두 번 적으면 글자 하나다.
        if (!quote.test(source[i + 1] ?? "")) break;
        text(c, true);
        i += 2;
      } else if (expands && c === "`") {
        escaped(true);
      } else if (expands && c === "$") {
        variable(true);
      } else {
        text(c, true);
        i++;
      }
    }
    i++;
  };
  /** 계산 속성(`@{N='KB'; E={...}}`)을 받는 명령의 인자인지. */
  const takesTable = () => {
    let at = tokens.length;
    while (at > 0 && tokens[at - 1]!.type !== "op") at--;
    const head = tokens[at];
    return head?.type === "word" && /^(select|sort)(-object)?$/i.test(literalOf(head.word) ?? "");
  };
  /** i 의 여는 괄호와 짝이 되는 닫는 괄호의 다음 자리. */
  const closing = (open: string, close: string): number | undefined => {
    let depth = 0;
    let quote: string | undefined;
    for (let at = i; at < source.length; at++) {
      const c = source[at]!;
      if (c === "`" && quote !== "'") at++;
      else if (quote) {
        if (c === quote) quote = undefined;
      } else if (c === "'" || c === '"') quote = c;
      else if (c === open) depth++;
      else if (c === close && --depth === 0) return at + 1;
    }
    return undefined;
  };
  const scriptBlock = () => {
    const end = closing("{", "}");
    if (end === undefined) throw new ShellSyntaxError("Missing closing '}' in statement block.");
    text(source.slice(i, end), true);
    i = end;
  };
  /** `( 명령 ) -연산자 값`. 연산자가 없는 괄호와 명령이 아닌 값의 괄호는 받지 않는다. */
  const expression = () => {
    const end = closing("(", ")");
    if (end === undefined) throw new ShellSyntaxError("Missing closing ')' in expression.");
    const inner = source.slice(i + 1, end - 1);
    const operator = /^(?:[ \t\r]|`\r?\n)*-([a-z]+)\b/i.exec(source.slice(end));
    if (!/^\s*[a-z(]/i.test(inner) || !operator || !isOperator(operator[1]!)) throw unsupported("( )");
    const commands = parsePowerShell(inner);
    if (commands.length !== 1) throw new ShellSyntaxError("Missing closing ')' in expression.");
    try {
      const { evaluate, end: next } = parseOperators(source, end);
      tokens.push({ type: "expression", expression: { source: commands, evaluate } });
      i = next;
    } catch (error) {
      if (error instanceof UsageError) throw new ShellSyntaxError(error.message);
      throw error;
    }
  };

  while (i < source.length) {
    const c = source[i]!;
    const two = source.slice(i, i + 2);
    if (c === " " || c === "\t" || c === "\r") {
      flush();
      i++;
    } else if (c === "#" && !word) {
      while (i < source.length && source[i] !== "\n") i++;
    } else if (c === "`") {
      // 줄 끝의 백틱은 줄 잇기다.
      if (/^`\r?\n/.test(source.slice(i))) {
        flush();
        i = source.indexOf("\n", i) + 1;
      } else escaped(true);
    } else if (SINGLE.test(c)) {
      quotedString(SINGLE);
    } else if (DOUBLE.test(c)) {
      quotedString(DOUBLE);
    } else if (c === "$") {
      variable(false);
    } else if (c === "{" && !word) {
      scriptBlock();
    } else if (c === "(" && !word && tokens.at(-1)?.type !== "word" && TOUCH.test(source.slice(i))) {
      const [all, path, value] = TOUCH.exec(source.slice(i))!;
      const unquote = (s: string) => s.replace(/^\[datetime\]/i, "").replace(/^(['"])(.*)\1$/s, "$2");
      for (const arg of ["Set-LastWriteTime", unquote(path!), /Get-Date/i.test(value!) ? "now" : unquote(value!)]) {
        text(arg, arg !== "Set-LastWriteTime");
        flush();
      }
      i += all.length;
    } else if (c === "(" && !word && tokens.at(-1)?.type !== "word") {
      expression();
    } else if (c === "(" || c === ")") {
      throw unsupported("( )");
    } else if (c === "@" && source[i + 1] === "{" && !word && takesTable()) {
      text("@", true);
      i++;
      scriptBlock();
    } else if (c === "@" && !word && /^@[({'"]/.test(source.slice(i))) {
      throw unsupported(source.slice(i, i + 2));
    } else if (c === ",") {
      flush();
      const last = tokens.at(-1);
      if (comma || last?.type !== "word") throw new ShellSyntaxError("Missing argument in parameter list.");
      comma = true;
      i++;
    } else if (two === "&&" || two === "||" || two === ">>" || two === ">&") {
      operator(two, 2);
    } else if (c === "|" || c === ";" || c === ">") {
      operator(c, 1);
    } else if (c === "\n") {
      // `,` 뒤에서 줄을 바꾸면 목록이 이어진다.
      if (comma && !word) i++;
      else operator(c, 1);
    } else if (c === "<") {
      throw unsupported("<");
    } else if (c === "&") {
      throw unsupported("& (call or background operator)");
    } else {
      text(c, false);
      i++;
    }
  }
  flush();
  if (comma) throw new ShellSyntaxError("Missing expression after ','.");
  return tokens;
}

/** `$x = 값`, `$env:X=값`. 값은 단어 하나만 받는다. */
const assignment: HeadRule = (tokens, at, command) => {
  const first = tokens[at]!;
  if (command.words.length > 0 || first.type !== "word") return at;
  const [variable, ...attached] = first.word;
  if (variable?.kind !== "var" || variable.quoted) return at;
  let next = at + 1;
  let rest: Word = attached;
  if (rest.length === 0) {
    const token = tokens[next];
    if (token?.type !== "word") return at;
    rest = token.word;
    next++;
  }
  const [equals, ...tail] = rest;
  if (equals?.kind !== "text" || equals.quoted || !equals.value.startsWith("=")) return at;
  let value: Word = equals.value === "=" ? tail : [{ ...equals, value: equals.value.slice(1) }, ...tail];
  if (value.length === 0) {
    const token = tokens[next];
    if (token?.type !== "word") throw new ShellSyntaxError("You must provide a value expression following the '=' operator.");
    value = token.word;
    next++;
  }
  if (tokens[next]?.type === "word") throw unsupported("expression on the right of '='");
  const env = /^env:(.+)$/i.exec(variable.name);
  command.assignments.push({ name: env ? env[1]! : `ps:${variable.name.toLowerCase()}`, value });
  return next;
};

/** 명령 자리의 따옴표 문자열은 값이다(`'x' | Set-Content f`). */
const literalValue: HeadRule = (tokens, at, command) => {
  const token = tokens[at]!;
  if (command.words.length === 0 && token.type === "word" && token.word[0]?.kind === "text" && token.word[0].quoted) {
    command.words.push([{ kind: "text", value: "Write-Output", quoted: false }]);
  }
  return at;
};

export const parsePowerShell = (source: string): Script =>
  parseTokens(tokenize(source), (tokens, at, command) => {
    const next = assignment(tokens, at, command);
    return next === at ? literalValue(tokens, at, command) : next;
  });
