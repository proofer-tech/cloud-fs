// PowerShell 스크립트 블록의 식. `Where-Object { $_.Length -gt 1KB -and $_.Name -like '*.md' }` 처럼
// 객체 하나(`$_`)를 값으로 바꾸는 식만 받는다. 명령은 `(Get-Date)` 하나뿐이고 문장과 대입은 없다.

import { segmentRegExp } from "./glob.js";
import type { Output } from "./io.js";
import { formatValue, getProperty, type PsObject } from "./objects.js";
import { UsageError } from "./registry.js";

export interface PsScope {
  /** `$_` */
  item: unknown;
  variable(name: string): unknown;
}

export type PsExpression = (scope: PsScope) => unknown;

const isObject = (value: unknown): value is PsObject =>
  typeof value === "object" && value !== null && typeof (value as PsObject).properties === "object";

export function toText(value: unknown): string {
  if (Array.isArray(value)) return value.map(toText).join(" ");
  if (isObject(value)) return value.text ?? String(getProperty(value, "FullName") ?? formatValue(Object.values(value.properties)[0]));
  return formatValue(value);
}

/** 값 하나를 흐르게 한다. 글자는 줄로, 숫자와 시각은 타입을 지닌 객체로 나간다. */
export function writeValue(out: Output, value: unknown): void {
  if (Array.isArray(value)) for (const v of value) writeValue(out, v);
  else if (typeof value === "string") out.writeString(value);
  else if (isObject(value)) out.writeObject(value);
  else if (value !== undefined && value !== null) out.writeObject({ properties: {}, text: formatValue(value), value });
}

export function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 1 || (value.length === 1 && truthy(value[0]));
  return value !== undefined && value !== null && value !== false && value !== 0 && value !== "";
}

const collators = {
  folded: new Intl.Collator("en", { sensitivity: "accent" }),
  cased: new Intl.Collator("en", { sensitivity: "variant" }),
};

function toNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value === null || value === undefined) return 0;
  const text = toText(value).trim();
  const number = /^0x[0-9a-f]+$/i.test(text) ? parseInt(text, 16) : text === "" ? 0 : Number(text);
  if (Number.isNaN(number)) throw new UsageError(`Cannot convert value "${text}" to a number.`);
  return number;
}

/** 시간대를 적지 않은 시각은 `touch` 와 같이 UTC 로 읽는다. */
export function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = toText(value).trim();
  const local = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d(?::\d\d(?:\.\d+)?)?)$/.exec(text);
  const slashed = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  const date = slashed
    ? new Date(Date.UTC(Number(slashed[3]), Number(slashed[1]) - 1, Number(slashed[2])))
    : new Date(local ? `${local[1]}T${local[2]}Z` : text);
  if (Number.isNaN(date.getTime())) throw new UsageError(`Cannot convert value "${text}" to a date.`);
  return date;
}

/** 오른쪽을 왼쪽의 타입으로 바꿔 비교한다. 빈 값은 가장 작다. 비교할 수 없으면 NaN 이다. */
export function compareValues(a: unknown, b: unknown, cased = false): number {
  const none = (v: unknown) => v === undefined || v === null;
  if (none(a) || none(b)) return Number(none(b)) - Number(none(a));
  try {
    if (typeof a === "number") return Math.sign(a - toNumber(b));
    if (typeof a === "boolean") return Number(a) - Number(truthy(b));
    if (a instanceof Date) return Math.sign(a.getTime() - toDate(b).getTime());
  } catch {
    return NaN;
  }
  return collators[cased ? "cased" : "folded"].compare(toText(a), toText(b));
}

function regexp(pattern: string, flags: string): RegExp {
  const inline = /^\(\?([a-z]+)\)/.exec(pattern);
  const source = inline ? pattern.slice(inline[0].length) : pattern;
  const all = new Set([...flags, ...[...(inline?.[1] ?? "")].filter((f) => "ims".includes(f))]);
  try {
    return new RegExp(source, [...all].join(""));
  } catch {
    throw new UsageError(`Invalid regular expression '${pattern}'.`);
  }
}

/** .NET 의 `$0`, `${1}`, `${이름}` 을 JS 의 치환 표기로 바꾼다. */
function replacement(to: string, pattern: string): string {
  return to.replace(/\$\$|\$0(?!\d)|\$\{(\w+)\}/g, (found, name?: string) => {
    if (found === "$$") return found;
    if (name === undefined || name === "0") return "$&";
    // 두 자리로 적어야 뒤의 숫자와 붙지 않는다.
    if (/^\d{1,2}$/.test(name)) return `$${name.padStart(2, "0")}`;
    return pattern.includes(`(?<${name}>`) ? `$<${name}>` : found;
  });
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === null || value === undefined ? [] : [value]);

/** 왼쪽이 배열이면 원소마다 적용한다. */
const each = (value: unknown, change: (value: unknown) => unknown) => (Array.isArray(value) ? value.map(change) : change(value));

type Operator = (a: unknown, b: unknown, cased: boolean) => unknown;

const COMPARE: Record<string, Operator> = {
  eq: (a, b, c) => compareValues(a, b, c) === 0,
  ne: (a, b, c) => compareValues(a, b, c) !== 0,
  gt: (a, b, c) => compareValues(a, b, c) > 0,
  ge: (a, b, c) => compareValues(a, b, c) >= 0,
  lt: (a, b, c) => compareValues(a, b, c) < 0,
  le: (a, b, c) => compareValues(a, b, c) <= 0,
  like: (a, b, c) => like(toText(b), c)(toText(a)),
  notlike: (a, b, c) => !like(toText(b), c)(toText(a)),
  match: (a, b, c) => regexp(toText(b), c ? "" : "i").test(toText(a)),
  notmatch: (a, b, c) => !regexp(toText(b), c ? "" : "i").test(toText(a)),
};

const WHOLE: Record<string, Operator> = {
  contains: (a, b, c) => list(a).some((v) => compareValues(v, b, c) === 0),
  notcontains: (a, b, c) => !WHOLE["contains"]!(a, b, c),
  in: (a, b, c) => WHOLE["contains"]!(b, a, c),
  notin: (a, b, c) => !WHOLE["contains"]!(b, a, c),
  replace: (a, b, c) => {
    const [pattern, to = ""] = list(b);
    const source = toText(pattern);
    const search = regexp(source, c ? "g" : "gi");
    const text = replacement(toText(to), source);
    return each(a, (v) => toText(v).replace(search, text));
  },
  split: (a, b, c) => {
    const separator = regexp(toText(list(b)[0]), c ? "" : "i");
    return list(each(a, (v) => toText(v).split(separator))).flat();
  },
  join: (a, b) => list(a).map(toText).join(toText(b)),
};

/** `-like` 의 와일드카드는 글자 전체와 맞춘다. `/` 와 줄바꿈도 글자다. */
function like(pattern: string, cased: boolean): (text: string) => boolean {
  const swap = (s: string) => s.replaceAll("/", "\u0001").replaceAll("\n", "\u0002");
  const whole = segmentRegExp(swap(pattern), !cased);
  const fold = cased ? (s: string) => s : (s: string) => s.toLowerCase();
  return (text) => (whole ? whole.test(swap(text)) : fold(text) === fold(pattern));
}

/** 이항 연산자 하나를 값에 적용한다. 왼쪽이 배열이면 맞는 것만 남긴다. */
export function applyOperator(name: string, a: unknown, b: unknown): unknown {
  const lower = name.toLowerCase();
  const plain = COMPARE[lower] ?? WHOLE[lower] ? lower : lower.slice(1);
  const cased = plain !== lower && lower.startsWith("c");
  const compare = COMPARE[plain];
  if (compare) return Array.isArray(a) ? a.filter((v) => compare(v, b, cased)) : compare(a, b, cased);
  return WHOLE[plain]!(a, b, cased);
}

export const isOperator = (name: string): boolean => {
  const lower = name.toLowerCase();
  const known = (n: string) => Object.hasOwn(COMPARE, n) || Object.hasOwn(WHOLE, n);
  return known(lower) || (/^[ci]/.test(lower) && known(lower.slice(1)));
};

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function property(value: unknown, name: string): unknown {
  if (isObject(value) && !("value" in value)) return getProperty(value, name);
  const v = isObject(value) ? value.value : value;
  const key = name.toLowerCase();
  if (typeof v === "string") return key === "length" ? v.length : undefined;
  if (Array.isArray(v)) return key === "count" || key === "length" ? v.length : v.map((e) => property(e, name));
  if (v instanceof Date) {
    if (key === "year") return v.getUTCFullYear();
    if (key === "month") return v.getUTCMonth() + 1;
    if (key === "day") return v.getUTCDate();
    if (key === "hour") return v.getUTCHours();
    if (key === "minute") return v.getUTCMinutes();
    if (key === "second") return v.getUTCSeconds();
    if (key === "dayofweek") return DAYS[v.getUTCDay()];
    if (key === "date") return new Date(Date.UTC(v.getUTCFullYear(), v.getUTCMonth(), v.getUTCDate()));
  }
  return undefined;
}

const DATE_STEPS: Record<string, number> = { adddays: 86_400_000, addhours: 3_600_000, addminutes: 60_000, addseconds: 1000 };

function method(target: unknown, name: string, args: unknown[]): unknown {
  const key = name.toLowerCase();
  const first = args[0];
  if (target instanceof Date) {
    const step = DATE_STEPS[key];
    if (step !== undefined) return new Date(target.getTime() + toNumber(first) * step);
    if (key === "addmonths" || key === "addyears") {
      const months = toNumber(first) * (key === "addyears" ? 12 : 1);
      const moved = new Date(target);
      moved.setUTCDate(1);
      moved.setUTCMonth(moved.getUTCMonth() + months);
      const last = new Date(Date.UTC(moved.getUTCFullYear(), moved.getUTCMonth() + 1, 0)).getUTCDate();
      moved.setUTCDate(Math.min(target.getUTCDate(), last));
      return moved;
    }
    if (key === "tostring") return first === undefined ? toText(target) : formatDate(target, toText(first));
  }
  if (key === "tostring") return toText(target);
  if (typeof target === "string") {
    const text = toText(first);
    if (key === "startswith") return target.startsWith(text);
    if (key === "endswith") return target.endsWith(text);
    if (key === "contains") return target.includes(text);
    if (key === "indexof") return target.indexOf(text);
    if (key === "tolower") return target.toLowerCase();
    if (key === "toupper") return target.toUpperCase();
    if (key === "trim") return target.trim();
    if (key === "trimstart") return target.trimStart();
    if (key === "trimend") return target.trimEnd();
    if (key === "replace") return target.replaceAll(text, () => toText(args[1]));
    if (key === "split") return target.split(text);
    if (key === "substring") return target.substr(toNumber(first), args[1] === undefined ? undefined : toNumber(args[1]));
  }
  throw new UsageError(`Method '${name}' is not supported here.`);
}

function formatDate(date: Date, format: string): string {
  const iso = date.toISOString();
  const parts: Record<string, string> = {
    yyyy: iso.slice(0, 4), yy: iso.slice(2, 4), MM: iso.slice(5, 7), dd: iso.slice(8, 10),
    HH: iso.slice(11, 13), mm: iso.slice(14, 16), ss: iso.slice(17, 19), fff: iso.slice(20, 23),
  };
  return format.replace(/yyyy|yy|MM|dd|HH|mm|ss|fff/g, (part) => parts[part]!);
}

const CASTS: Record<string, (value: unknown) => unknown> = {
  int: (v) => roundEven(toNumber(v)),
  long: (v) => roundEven(toNumber(v)),
  double: toNumber,
  string: toText,
  bool: truthy,
  datetime: toDate,
};

/** `[math]::Round(...)` 같은 정적 호출. */
const MATH: Record<string, (...args: number[]) => number> = {
  round: (n, digits = 0) => roundEven(n * 10 ** digits) / 10 ** digits,
  floor: Math.floor,
  ceiling: Math.ceil,
  abs: Math.abs,
  max: Math.max,
  min: Math.min,
  truncate: Math.trunc,
};

/** .NET 은 가운데 값을 짝수 쪽으로 반올림한다. */
function roundEven(n: number): number {
  const floor = Math.floor(n);
  return n - floor === 0.5 ? floor + (floor % 2 === 0 ? 0 : 1) : Math.round(n);
}

const UNITS: Record<string, number> = { kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4, pb: 1024 ** 5 };

class Parser {
  private at = 0;
  /** 메서드 인자에서는 `,` 가 배열이 아니라 인자를 나눈다. */
  private commas = true;
  /** 괄호 밖의 줄바꿈에서 식이 끝나는지. 스크립트 블록 안이 아니라 명령줄에 적은 식이다. */
  private inline = false;

  constructor(private readonly source: string) {}

  /** source 의 at 부터 left 뒤에 이어지는 연산자들. 읽을 수 있는 곳까지만 읽는다. */
  operators(at: number, left: PsExpression): { evaluate: PsExpression; end: number } {
    this.at = at;
    this.inline = true;
    const evaluate = this.or(left);
    return { evaluate, end: this.at };
  }

  parse(): PsExpression {
    this.space();
    if (this.at >= this.source.length) return () => undefined;
    const value = this.or();
    this.space();
    if (this.at < this.source.length) this.fail();
    return value;
  }

  /** `@{ 이름 = 식; ... }` 의 짝들. */
  table(): Map<string, PsExpression | { block: string }> {
    const entries = new Map<string, PsExpression | { block: string }>();
    if (!this.take(/^@\{/)) this.fail();
    for (;;) {
      this.take(/^[\s;]+/);
      if (this.take(/^\}/)) break;
      const key = this.take(/^(['"]?)(\w+)\1\s*=/);
      if (!key) this.fail();
      this.space();
      const block = this.block();
      entries.set(key[2]!.toLowerCase(), block === undefined ? this.or() : { block });
      this.take(/^[ \t\r]*/);
      if (!/^[;\n}]/.test(this.rest())) this.fail();
    }
    this.space();
    if (this.at < this.source.length) this.fail();
    return entries;
  }

  private block(): string | undefined {
    if (this.source[this.at] !== "{") return undefined;
    let depth = 0;
    let quote: string | undefined;
    for (let i = this.at; i < this.source.length; i++) {
      const c = this.source[i]!;
      if (quote) {
        if (c === quote) quote = undefined;
      } else if (c === "'" || c === '"') quote = c;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        const found = this.source.slice(this.at, i + 1);
        this.at = i + 1;
        return found;
      }
    }
    return this.fail();
  }

  private rest(): string {
    return this.source.slice(this.at);
  }

  private fail(): never {
    const near = this.rest().trim().slice(0, 20);
    throw new UsageError(near ? `Unsupported or unexpected expression near '${near}'.` : "The expression is incomplete.");
  }

  private take(pattern: RegExp): RegExpExecArray | null {
    const found = pattern.exec(this.rest());
    if (found) this.at += found[0].length;
    return found;
  }

  private space(): void {
    this.take(this.inline ? /^([ \t\r]|`\r?\n)+/ : /^(\s|`\r?\n)+/);
  }

  /** 이항 연산자와 `,` 뒤에서는 줄을 바꿔도 식이 이어진다. */
  private wrap(): void {
    this.take(/^(\s|`\r?\n)+/);
  }

  private token(pattern: RegExp): RegExpExecArray | null {
    this.space();
    return this.take(pattern);
  }

  /** 괄호 안의 식. */
  private group(commas: boolean): PsExpression {
    const { commas: before, inline } = this;
    this.commas = commas;
    this.inline = false;
    const value = this.or();
    this.commas = before;
    this.inline = inline;
    return value;
  }

  private or(first?: PsExpression): PsExpression {
    let left = this.comparison(first);
    for (let found; (found = this.token(/^-(and|or|xor)\b/i)); ) {
      const a = left;
      this.wrap();
      const b = this.comparison();
      const op = found[1]!.toLowerCase();
      // PowerShell 의 -and, -or, -xor 는 우선순위가 같고 왼쪽부터 묶인다.
      if (op === "and") left = (s) => truthy(a(s)) && truthy(b(s));
      else if (op === "or") left = (s) => truthy(a(s)) || truthy(b(s));
      else left = (s) => truthy(a(s)) !== truthy(b(s));
    }
    return left;
  }

  private comparison(first?: PsExpression): PsExpression {
    let left = first ?? this.sum();
    for (;;) {
      this.space();
      const found = /^-([a-z]+)\b/i.exec(this.rest());
      if (!found || !isOperator(found[1]!)) return left;
      this.at += found[0].length;
      this.wrap();
      const a = left;
      const b = this.sum();
      const name = found[1]!;
      left = (s) => applyOperator(name, a(s), b(s));
    }
  }

  private sum(): PsExpression {
    let left = this.product();
    for (let found; (found = this.token(/^([+-])(?![a-z])/i)); ) {
      const a = left;
      const b = this.product();
      left = found[1] === "+" ? (s) => add(a(s), b(s)) : (s) => toNumber(a(s)) - toNumber(b(s));
    }
    return left;
  }

  private product(): PsExpression {
    let left = this.array();
    for (let found; (found = this.token(/^[*/%]/)); ) {
      const a = left;
      const b = this.array();
      const op = found[0];
      left = (s) => {
        const x = toNumber(a(s));
        const y = toNumber(b(s));
        if (op === "*") return x * y;
        if (y === 0) throw new UsageError("Attempted to divide by zero.");
        return op === "/" ? x / y : x % y;
      };
    }
    return left;
  }

  /** `,` 는 산술보다 먼저 묶인다. */
  private array(): PsExpression {
    const first = this.unary();
    const items = [first];
    while (this.commas && this.token(/^,/)) {
      this.wrap();
      items.push(this.unary());
    }
    return items.length === 1 ? first : (s) => items.map((item) => item(s));
  }

  private unary(): PsExpression {
    if (this.token(/^(!|-not\b)/i)) {
      const value = this.unary();
      return (s) => !truthy(value(s));
    }
    const cast = this.token(/^\[(\w+)\](?!::)/);
    if (cast) {
      const convert = CASTS[cast[1]!.toLowerCase()];
      if (!convert) throw new UsageError(`Unable to find type [${cast[1]}].`);
      const value = this.unary();
      return (s) => convert(value(s));
    }
    const sign = this.token(/^-(?=[\d.($])/);
    if (sign) {
      const value = this.unary();
      return (s) => -toNumber(value(s));
    }
    return this.postfix();
  }

  private postfix(): PsExpression {
    let value = this.primary();
    for (;;) {
      // `.` 앞뒤에는 빈칸을 두지 않는다.
      const member = this.take(/^\.(\w+)/);
      if (member) {
        const name = member[1]!;
        const target = value;
        if (this.take(/^\(/)) {
          const args = this.args(")");
          value = (s) => method(target(s), name, args.map((a) => a(s)));
        } else value = (s) => property(target(s), name);
      } else if (this.take(/^\[/)) {
        const target = value;
        const index = this.group(true);
        if (!this.token(/^\]/)) this.fail();
        value = (s) => {
          const items = target(s);
          const from = typeof items === "string" ? [...items] : list(items);
          return from.at(toNumber(index(s)));
        };
      } else return value;
    }
  }

  private args(close: string): PsExpression[] {
    const args: PsExpression[] = [];
    this.space();
    while (this.source[this.at] !== close) {
      args.push(this.group(false));
      this.space();
      if (this.source[this.at] === ",") this.at++;
      else if (this.source[this.at] !== close) this.fail();
    }
    this.at++;
    return args;
  }

  private primary(): PsExpression {
    this.space();
    const number = this.take(/^(0x[0-9a-f]+|\d+(?:\.\d+)?|\.\d+)(kb|mb|gb|tb|pb)?(?!\w)/i);
    if (number) {
      const value = Number(number[1]) * (UNITS[number[2]?.toLowerCase() ?? ""] ?? 1);
      return () => value;
    }
    const single = this.take(/^'((?:[^']|'')*)'/);
    if (single) {
      const value = single[1]!.replaceAll("''", "'");
      return () => value;
    }
    if (this.source[this.at] === '"') return this.expandable();
    const math = this.take(/^\[math\]::(\w+)\(/i);
    if (math) {
      const run = MATH[math[1]!.toLowerCase()];
      if (!run) throw new UsageError(`Method '[math]::${math[1]}' is not supported here.`);
      const args = this.args(")");
      return (s) => run(...args.map((a) => toNumber(a(s))));
    }
    if (this.take(/^\(\s*Get-Date\s*\)/i)) return () => new Date();
    if (this.take(/^\[datetime\]::(Now|UtcNow)\b/i)) return () => new Date();
    if (this.take(/^@\(/)) {
      this.space();
      if (this.take(/^\)/)) return () => [];
      const value = this.group(true);
      if (!this.token(/^\)/)) this.fail();
      return (s) => list(value(s));
    }
    if (this.take(/^\(/)) {
      const value = this.group(true);
      if (!this.token(/^\)/)) this.fail();
      return value;
    }
    return this.variable() ?? this.fail();
  }

  private variable(): PsExpression | undefined {
    const found = this.take(/^\$(?:\{((?:env:)?\w+)\}|((?:env:)?\w+))/i);
    if (!found) return undefined;
    const name = (found[1] ?? found[2])!;
    const lower = name.toLowerCase();
    if (lower === "_" || lower === "psitem") {
      return (s) => (isObject(s.item) && "value" in s.item ? s.item.value : s.item);
    }
    if (lower === "true" || lower === "false") return () => lower === "true";
    if (lower === "null") return () => null;
    return (s) => s.variable(name);
  }

  /** 큰따옴표 문자열. `$x`, `$_`, `$( )` 를 푼다. */
  private expandable(): PsExpression {
    const parts: PsExpression[] = [];
    let text = "";
    const flush = () => {
      const value = text;
      if (value) parts.push(() => value);
      text = "";
    };
    this.at++;
    for (;;) {
      const c = this.source[this.at];
      if (c === undefined) throw new UsageError("The string is missing the terminator: \".");
      if (c === '"') {
        this.at++;
        if (this.source[this.at] !== '"') break;
        text += '"';
        this.at++;
      } else if (c === "`" && this.at + 1 < this.source.length) {
        const next = this.source[this.at + 1]!;
        text += ({ n: "\n", t: "\t", r: "\r", "0": "\0" } as Record<string, string>)[next] ?? next;
        this.at += 2;
      } else if (this.take(/^\$\(/)) {
        flush();
        parts.push(this.group(true));
        if (!this.token(/^\)/)) this.fail();
      } else {
        const variable = c === "$" ? this.variable() : undefined;
        if (variable) {
          flush();
          parts.push(variable);
        } else {
          text += c;
          this.at++;
        }
      }
    }
    flush();
    return (s) => parts.map((part) => toText(part(s))).join("");
  }
}

function add(a: unknown, b: unknown): unknown {
  if (typeof a === "string") return a + toText(b);
  if (Array.isArray(a)) return [...a, ...list(b)];
  return toNumber(a) + toNumber(b);
}

export const isBlock = (text: string): boolean => /^\{[\s\S]*\}$/.test(text);

/** `{ 식 }` 을 읽는다. */
export function parseBlock(text: string): PsExpression {
  return new Parser(text.slice(1, -1)).parse();
}

/** 계산 속성 `@{ Name = ...; Expression = { ... } }`. */
export function parseTable(text: string): Map<string, PsExpression | { block: string }> {
  return new Parser(text).table();
}

/** 명령줄의 `( 명령 )` 뒤에 붙은 `-replace 'a','b'`. 명령의 출력은 `item` 으로 받는다. */
export const parseOperators = (source: string, at: number) => new Parser(source).operators(at, (s) => s.item);
