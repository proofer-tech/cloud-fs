// cmd 방언 파서. `^` 가 이스케이프, `&` 가 이어 실행, `%VAR%` 가 변수다.

import { ShellSyntaxError, type ForLoop, type Script, type Word } from "./ast.js";
import { literalOf, parseTokens, unsupported, type HeadRule, type Operator, type Token } from "./grammar.js";

const VARIABLE = /^%([A-Za-z_][A-Za-z0-9_()]*)%/;
const DECLARATION = /\bfor\s+(?:\/[dlrf]\s+(?:(?:"[^"]*"|[^\s%"]+)\s+)?)*%%?([A-Za-z])\s+in\b/gi;

/** `for` 변수 참조의 이름. `%~nxI` 는 `for:nx~I`, `%I` 는 `for:I` 다. */
export const LOOP_REFERENCE = /^for:(?:([a-z]*)(~))?([A-Za-z])$/;

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let word: Word | undefined;
  let quoted = false;
  let i = 0;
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
    return echo(words[0]) || ((words[0] === "if" || words[0] === "for") && words.some(echo));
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
      (word ??= []).push({ kind: "var", name: `for:${modifiers}${loop[2]}`, quoted });
      i += loop[0].length;
    } else if (variable) {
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

/**
 * `for [/d] [/l] [/r [폴더]] %I in (목록) do 명령`. cmd 처럼 `do` 뒤의 그 줄 전부가 본문이고,
 * `do (` 로 열면 닫는 괄호까지다.
 */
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

  const body: Token[] = [];
  if (startsWith(wordAt(i), "(")) {
    let word = trimmed(wordAt(i), "head");
    for (;;) {
      const next = tokens[i + 1];
      const closes = endsWith(word, ")") && (next === undefined || next.type === "op");
      if (closes) word = trimmed(word, "tail");
      if (word.length > 0) body.push({ type: "word", word });
      i++;
      if (closes) break;
      while (tokens[i]?.type === "op") body.push(tokens[i++]!);
      word = wordAt(i);
    }
  } else {
    while (i < tokens.length && !(tokens[i]!.type === "op" && (tokens[i] as { op: string }).op === "\n")) body.push(tokens[i++]!);
  }
  const head = body.find((token) => !(token.type === "op" && token.op === "\n"));
  if (head?.type === "word" && startsWith(head.word, "@")) head.word = trimmed(head.word, "head");

  const parsed = parseTokens(body, forRule);
  if (parsed.length === 0) throw fail();
  command.loop = { variable, kind, ...(recurse ? { recurse } : {}), set, body: parsed };
  return i;
};

export const parseCmd = (source: string): Script => parseTokens(tokenize(source), forRule);
