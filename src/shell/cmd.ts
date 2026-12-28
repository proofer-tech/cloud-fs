// cmd 방언 파서. `^` 가 이스케이프, `&` 가 이어 실행, `%VAR%` 가 변수다.

import { ShellSyntaxError, type ForLoop, type Script, type Word } from "./ast.js";
import { literalOf, parseTokens, unsupported, type HeadRule, type Operator, type Token } from "./grammar.js";

const VARIABLE = /^%([A-Za-z_][A-Za-z0-9_()]*)%/;
const DECLARATION = /\bfor\s+(?:\/[dlrf]\s+(?:(?:"[^"]*"|[^\s%"]+)\s+)?)*%%?([A-Za-z])\s+in\b/gi;

/** `for` 변수 참조의 이름. `%~nxI` 는 `for:nx~I`, `%I` 는 `for:I` 다. */
export const LOOP_REFERENCE = /^for:(?:([a-z]*)(~))?([A-Za-z])$/;

const lowerOf = (word: Word | undefined) => (word ? literalOf(word)?.toLowerCase() : undefined);

/** 따옴표 안과 변수를 `x` 로 가린 글자. 따옴표 밖의 `==` 를 찾는 데 쓴다. */
const shapeOf = (word: Word | undefined) =>
  word?.map((part) => (part.kind === "text" && !part.quoted ? part.value : "x")).join("") ?? "";

/** `if` 뒤의 `[/i] [not] 조건` 이 차지하는 단어 수. 조건이 덜 적혔으면 undefined 다. */
function conditionLength(words: Word[]): number | undefined {
  let at = 0;
  if (lowerOf(words[at]) === "/i") at++;
  if (lowerOf(words[at]) === "not") at++;
  const head = lowerOf(words[at]);
  let end: number;
  if (head === "exist" || head === "errorlevel") end = at + 2;
  else if (shapeOf(words[at]).includes("==")) end = at + (shapeOf(words[at]).endsWith("==") ? 2 : 1);
  else if (shapeOf(words[at + 1]).startsWith("==")) end = at + (shapeOf(words[at + 1]) === "==" ? 3 : 2);
  else return undefined;
  return end <= words.length ? end : undefined;
}

/** 이 단어들 바로 뒤가 명령 자리인지. `else`, `if 조건`, `for ... do` 뒤도 명령 자리다. */
function expectsCommand(words: Word[]): boolean {
  if (words.length === 0) return true;
  const head = lowerOf(words[0]);
  if (head === "else") return expectsCommand(words.slice(1));
  if (head === "if") {
    const length = conditionLength(words.slice(1));
    return length !== undefined && expectsCommand(words.slice(1 + length));
  }
  const body = head === "for" ? words.findIndex((word) => lowerOf(word) === "do") : -1;
  return body >= 0 && expectsCommand(words.slice(body + 1));
}

/** `echo`, `echo.`, `echo(` 와 뒤를 붙여 쓴 `echo/x`, `echo\x`, `echo..x`. */
const ECHO = /^echo(?:[.(]?$|[\\/]|\.\.)/i;
const GLUED_ECHO = /^echo(?:[.(\\/])/i;

/** 명령 이름이 `echo` 인 명령의 단어들인지. `else`, `if 조건`, `for ... do` 뒤의 명령을 본다. */
function isEcho(words: Word[]): boolean {
  const head = lowerOf(words[0]);
  if (head === undefined) return false;
  if (head === "else") return isEcho(words.slice(1));
  if (head === "if") {
    const length = conditionLength(words.slice(1));
    return length !== undefined && isEcho(words.slice(1 + length));
  }
  if (head === "for") {
    const body = words.findIndex((word) => lowerOf(word) === "do");
    return body >= 0 && isEcho(words.slice(body + 1));
  }
  return ECHO.test(head);
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let word: Word | undefined;
  let quoted = false;
  let i = 0;
  /** 열린 블록 수. 블록 안에서만 `)` 가 닫는 괄호다. */
  let depth = 0;
  /** `for ... in (` 목록 안. 그 `)` 는 블록을 닫지 않는다. */
  let inSet = false;
  // `for` 가 선언한 글자만 변수 참조로 읽는다. 배치의 `%%I` 와 명령줄의 `%I` 를 모두 받는다.
  const letters = [...source.matchAll(DECLARATION)].map((m) => m[1]).join("");
  const reference = letters ? new RegExp(`^%%?(?:~([fdpnxsatzFDPNXSATZ]*))?([${letters}])`) : undefined;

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
  const redirected = (at: number) => {
    const token = tokens[at];
    return token?.type === "op" && /^[<>]/.test(token.op);
  };
  /** 지금 명령의 단어들. `targets` 가 false 면 리다이렉트 대상을 뺀다. */
  const current = (targets = true): Word[] => {
    const words: Word[] = [];
    for (let at = tokens.length - 1; at >= 0; at--) {
      const token = tokens[at]!;
      if (token.type === "word") {
        if (targets || !redirected(at - 1)) words.unshift(token.word);
      } else if (token.type !== "op" || !/^[<>]/.test(token.op)) break;
    }
    return words;
  };
  const variablePart = (name: string) => {
    // `echo` 의 인자는 변수 값을 공백에서 나누지 않는다.
    const whole = quoted || (!redirected(tokens.length - 1) && isEcho(current(false)));
    (word ??= []).push({ kind: "var", name, quoted: whole });
  };
  /** 명령 이름이 올 자리인지. 다른 자리의 괄호는 파일 이름이다(`보고서 (1).md`). */
  const atCommand = () => {
    const last = tokens.at(-1);
    if (word || (last?.type === "op" && /^[<>]/.test(last.op))) return false;
    return expectsCommand(current());
  };

  /** `echo` 는 따옴표를 글자 그대로 낸다(`echo {"a":1} > f`). */
  const inEcho = () => {
    const words = current().map((w) => (w[0]?.kind === "text" ? w[0].value : "").toLowerCase());
    const echo = (w: string | undefined) => w === "echo" || w === "echo." || w === "echo(";
    return echo(words[0]) || (["if", "for", "else"].includes(words[0] ?? "") && words.some(echo));
  };

  while (i < source.length) {
    const c = source[i]!;
    const two = source.slice(i, i + 2);
    const rest = c === "%" ? source.slice(i) : "";
    // cmd 는 `%VAR%` 를 먼저 풀고 `for` 변수를 나중에 푼다.
    const found = rest && !rest.startsWith("%%") ? VARIABLE.exec(rest) : null;
    // `%I%J` 는 변수 `I` 가 아니라 `for` 변수 둘이다.
    const variable = found && found[1]!.length === 1 && reference?.test(rest) ? null : found;
    const loop = rest && !variable ? (reference?.exec(rest) ?? null) : null;
    if (loop) {
      const modifiers = loop[1] === undefined ? "" : `${loop[1].toLowerCase()}~`;
      variablePart(`for:${modifiers}${loop[2]}`);
      i += loop[0].length;
    } else if (variable) {
      variablePart(variable[1]!);
      i += variable[0].length;
    } else if (c === "\n") {
      quoted = false;
      if (inSet) {
        flush();
        i++;
      } else operator("\n", 1);
    } else if (c === '"') {
      const keep = inEcho();
      quoted = !quoted;
      text(keep ? '"' : "", true);
      i++;
    } else if (quoted) {
      text(c);
      i++;
    } else if (c === " " || c === "\t" || c === "\r") {
      // `echo` 는 구분자 하나를 뺀 나머지 공백을 그대로 낸다. 리다이렉트를 뺀 자리의 공백도 남는다.
      const target = redirected(tokens.length - 1);
      const head = word?.[0]?.kind === "text" ? word[0].value : "";
      // `echo.`, `echo(`, `echo/x` 는 그 글자가 구분자라 첫 공백도 낸다.
      const glued = !target && GLUED_ECHO.test(head) && isEcho([...current(false), word!]);
      if (c === "\r" || (target && !word) || !(glued || isEcho(current(false)))) flush();
      else {
        if (target || glued) flush();
        text(c, true);
        // `2>` 의 숫자는 앞의 공백과 다른 단어여야 한다.
        if (/^\d[<>]/.test(source.slice(i + 1, i + 3))) flush();
      }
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
      depth++;
      operator("(", 1);
    } else if (c === ")" && depth > 0 && !inSet) {
      depth--;
      operator(")", 1);
    } else if (c === "@" && atCommand()) {
      i++;
    } else {
      if (c === "(" && !word) {
        const words = current();
        if (lowerOf(words.at(-1)) === "in" && words.some((w) => lowerOf(w) === "for")) inSet = true;
      } else if (c === ")") inSet = false;
      // `[ ]` 는 cmd 의 와일드카드가 아니다.
      text(c, c === "[" || c === "]");
      i++;
    }
  }
  flush();
  return tokens;
}

/** 따옴표 밖 글자를 `,` `;` 로도 나눈다. */
function setItems(word: Word): Word[] {
  const items: Word[] = [[]];
  for (const part of word) {
    if (part.kind !== "text" || part.quoted) {
      items.at(-1)!.push(part);
      continue;
    }
    for (const [i, value] of part.value.split(/[,;]/).entries()) {
      if (i > 0) items.push([]);
      if (value !== "") items.at(-1)!.push({ ...part, value });
    }
  }
  return items.filter((item) => item.length > 0);
}

const startsWith = (word: Word, c: string) => word[0]?.kind === "text" && !word[0].quoted && word[0].value.startsWith(c);
const endsWith = (word: Word, c: string) => {
  const last = word.at(-1);
  return last?.kind === "text" && !last.quoted && last.value.endsWith(c);
};
/** 맨 앞이나 맨 뒤 글자 하나를 뗀다. */
function trimmed(word: Word, side: "head" | "tail"): Word {
  const out = [...word];
  const index = side === "head" ? 0 : out.length - 1;
  const part = out[index]!;
  if (part.kind === "text") {
    const value = side === "head" ? part.value.slice(1) : part.value.slice(0, -1);
    if (value === "") out.splice(index, 1);
    else out[index] = { ...part, value };
  }
  return out;
}

const isOp = (token: Token | undefined, ...ops: Operator[]) => token?.type === "op" && ops.includes(token.op);

/**
 * `at` 에서 시작하는 `if`, `for` 본문이 끝나는 위치. 괄호로 열면 닫는 괄호와 뒤의 리다이렉트까지,
 * 아니면 그 줄 전부다.
 */
function bodyEnd(tokens: Token[], at: number): number {
  const grouped = isOp(tokens[at], "(");
  let depth = 0;
  let i = at;
  for (; i < tokens.length; i++) {
    if (isOp(tokens[i], "(")) depth++;
    else if (isOp(tokens[i], ")")) {
      if (depth === 0) break;
      depth--;
      if (grouped && depth === 0) {
        i++;
        while (isOp(tokens[i], "<", ">", ">>", ">&")) i += 2;
        break;
      }
    } else if (depth === 0 && isOp(tokens[i], "\n")) break;
  }
  return i;
}

function parseBody(tokens: Token[], from: number, to: number): Script {
  const parsed = parseTokens(tokens.slice(from, to), cmdRule);
  if (parsed.length === 0) throw new ShellSyntaxError("expected a command");
  return parsed;
}

/** `if 조건 명령`, `if 조건 (..) else (..)`. `else` 는 괄호로 닫은 본문 뒤에만 온다. */
const ifRule: HeadRule = (tokens, at, command) => {
  const head = tokens[at];
  if (command.words.length > 0 || head?.type !== "word" || lowerOf(head.word) !== "if") return at;
  const words: Word[] = [];
  for (let i = at + 1; tokens[i]?.type === "word"; i++) words.push((tokens[i] as { word: Word }).word);
  const length = conditionLength(words);
  // 조건이 잘못됐으면 `if` 명령이 에러를 낸다.
  if (length === undefined) return at;

  const from = at + 1 + length;
  let end = bodyEnd(tokens, from);
  command.words.push(head.word, ...words.slice(0, length));
  command.branch = { then: parseBody(tokens, from, end) };
  const next = tokens[end];
  if (isOp(tokens[from], "(") && next?.type === "word" && lowerOf(next.word) === "else") {
    const elseEnd = bodyEnd(tokens, end + 1);
    command.branch.else = parseBody(tokens, end + 1, elseEnd);
    end = elseEnd;
  }
  return end;
};

/** `for [/d] [/l] [/r [폴더]] %I in (목록) do 명령`. */
const forRule: HeadRule = (tokens, at, command) => {
  const lower = (token: Token | undefined) => (token?.type === "word" ? literalOf(token.word)?.toLowerCase() : undefined);
  if (command.words.length > 0 || command.redirects.length > 0 || lower(tokens[at]) !== "for") return at;
  const fail = () => new ShellSyntaxError("for: expected 'for %I in (set) do command'");
  let i = at + 1;
  const wordAt = (index: number): Word => {
    const token = tokens[index];
    if (token?.type !== "word") throw fail();
    return token.word;
  };

  let kind: ForLoop["kind"] = "files";
  let recurse: Word | undefined;
  for (let option = lower(tokens[i]); option?.startsWith("/"); option = lower(tokens[i])) {
    i++;
    if (option === "/d") kind = "dirs";
    else if (option === "/l") kind = "range";
    else if (option === "/r") {
      const next = wordAt(i);
      if (next[0]?.kind === "var" && LOOP_REFERENCE.test(next[0].name)) recurse = [{ kind: "text", value: ".", quoted: false }];
      else {
        recurse = next;
        i++;
      }
    } else throw unsupported(`for ${option}`);
  }

  const declared = wordAt(i++);
  const variable = declared.length === 1 && declared[0]!.kind === "var" ? /^for:([A-Za-z])$/.exec(declared[0]!.name)?.[1] : undefined;
  if (!variable || lower(tokens[i++]) !== "in") throw fail();

  const set: Word[] = [];
  for (let first = true; ; first = false) {
    const token = tokens[i++];
    if (token?.type === "op" && token.op === "\n") continue;
    if (token?.type !== "word") throw fail();
    let word = token.word;
    if (first) {
      if (!startsWith(word, "(")) throw fail();
      word = trimmed(word, "head");
    }
    const closed = endsWith(word, ")");
    if (closed) word = trimmed(word, "tail");
    set.push(...setItems(word));
    if (closed) break;
  }
  if (lower(tokens[i++]) !== "do") throw fail();

  const end = bodyEnd(tokens, i);
  command.loop = { variable, kind, ...(recurse ? { recurse } : {}), set, body: parseBody(tokens, i, end) };
  return end;
};

const cmdRule: HeadRule = (tokens, at, command) => {
  const next = ifRule(tokens, at, command);
  return next === at ? forRule(tokens, at, command) : next;
};

export const parseCmd = (source: string): Script => parseTokens(tokenize(source), cmdRule);
