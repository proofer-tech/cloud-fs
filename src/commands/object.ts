// PowerShell 의 객체 필터: Where-Object, Select-Object, Sort-Object.
// 글자를 받으면 줄 하나가 객체 하나다.

import { formatValue, propertyName, type PsObject } from "../shell/objects.js";
import {
  applyOperator,
  compareValues,
  isBlock,
  isOperator,
  parseBlock,
  parseTable,
  property,
  toText,
  truthy,
  type PsExpression,
  type PsScope,
} from "../shell/psexpr.js";
import { UsageError, type CommandRegistry, type Invocation } from "../shell/registry.js";
import { count, nameMatcher, textLines } from "./common.js";

type Item = string | PsObject;

const readItems = (call: Invocation): Item[] => call.stdin.readObjects() ?? textLines(call.stdin.read());

function writeItem(call: Invocation, item: Item): void {
  if (typeof item === "string") call.stdout.write(`${item}\n`);
  else call.stdout.writeObject(item);
}

/** 값 하나를 흐르게 한다. 글자는 줄로, 숫자와 시각은 타입을 지닌 객체로 나간다. */
function writeValue(call: Invocation, value: unknown): void {
  if (Array.isArray(value)) for (const v of value) writeValue(call, v);
  else if (typeof value === "string") call.stdout.write(`${value}\n`);
  else if (typeof value === "object" && value !== null && "properties" in value) call.stdout.writeObject(value as PsObject);
  else if (value !== undefined && value !== null) call.stdout.writeObject({ properties: {}, text: formatValue(value), value });
}

const scope = (call: Invocation, item: unknown): PsScope => ({
  item,
  variable: (name) => {
    const env = /^env:(.+)$/i.exec(name);
    return call.state.vars.get(env ? env[1]! : `ps:${name.toLowerCase()}`);
  },
});

const scalar = (item: Item): unknown => (typeof item === "string" ? item : "value" in item ? item.value : item);

// Where-Object

/** 명령줄에 그냥 적은 값. `$true` 는 해석기가 풀어 `True` 로 온다. */
function literal(text: string): unknown {
  if (/^(true|false)$/i.test(text)) return text.toLowerCase() === "true";
  const size = /^(\d+(?:\.\d+)?)(kb|mb|gb|tb|pb)$/i.exec(text);
  return size ? parseBlock(`{${text}}`)({ item: undefined, variable: () => undefined }) : text;
}

/** `{ 식 }` 이거나 `속성 -연산자 값` 이다. */
function predicate(call: Invocation): (item: Item) => boolean {
  let name: string | undefined;
  let operator: string | undefined;
  let block: PsExpression | undefined;
  let negated = false;
  const values: string[] = [];
  for (let i = 0; i < call.argv.length; i++) {
    const arg = call.argv[i]!;
    const flag = /^-([a-z]+)$/i.exec(arg)?.[1]?.toLowerCase();
    if (flag === "filterscript" && call.argv[i + 1] !== undefined) block = parseBlock(call.argv[++i]!);
    else if (flag === "property" && call.argv[i + 1] !== undefined) name = call.argv[++i];
    else if (flag === "value" && operator !== undefined) continue;
    else if (flag === "not" && operator === undefined) negated = true;
    else if (flag !== undefined && operator === undefined && isOperator(flag)) operator = flag;
    else if (flag !== undefined && operator === undefined) {
      throw new UsageError(`A parameter cannot be found that matches parameter name '${flag}'.`);
    } else if (operator !== undefined) values.push(arg);
    else if (block === undefined && name === undefined && isBlock(arg)) block = parseBlock(arg);
    else if (name === undefined) name = arg;
    else throw new UsageError(`A positional parameter cannot be found that accepts argument '${arg}'.`);
  }
  if (block) {
    if (name !== undefined || operator !== undefined || negated) throw new UsageError("Parameter set cannot be resolved using the specified named parameters.");
    const test = block;
    return (item) => truthy(test(scope(call, scalar(item))));
  }
  if (name === undefined) throw new UsageError("Specify a script block or a property name.");
  const key = name;
  const read = (item: Item) => (key === "_" ? scalar(item) : property(item, key));
  if (operator === undefined) return (item) => truthy(read(item)) !== negated;
  if (values.length === 0) throw new UsageError(`Missing an argument for parameter '${operator}'.`);
  const op = operator;
  const right = values.length === 1 ? literal(values[0]!) : values.map(literal);
  return (item) => truthy(applyOperator(op, read(item), right)) !== negated;
}

async function whereObject(call: Invocation): Promise<number> {
  const matches = predicate(call);
  for (const item of readItems(call)) if (matches(item)) writeItem(call, item);
  return 0;
}

// Select-Object, Sort-Object

interface Column {
  name: string;
  read(item: Item): unknown;
  descending?: boolean;
}

/** `Name`, `{ 식 }`, `@{ N='이름'; E={ 식 } }`. 와일드카드는 부르는 쪽이 먼저 푼다. */
function column(call: Invocation, spec: string): Column {
  const evaluate = (expression: PsExpression) => (item: Item) => expression(scope(call, scalar(item)));
  if (isBlock(spec)) return { name: spec.slice(1, -1).trim(), read: evaluate(parseBlock(spec)) };
  if (!spec.startsWith("@{")) return { name: spec, read: (item) => property(item, spec) };

  const known = { name: ["name", "n", "label", "l"], expression: ["expression", "e"], descending: ["descending", "d"], ascending: ["ascending", "a"] };
  const found: Partial<Record<keyof typeof known, PsExpression | { block: string }>> = {};
  for (const [key, value] of parseTable(spec)) {
    const kind = (Object.keys(known) as (keyof typeof known)[]).find((k) => known[k].includes(key));
    if (!kind) throw new UsageError(`The ${key} key is not valid.`);
    found[kind] = value;
  }
  const constant = (value: PsExpression | { block: string } | undefined) =>
    typeof value === "function" ? value(scope(call, undefined)) : undefined;
  const { expression } = found;
  if (!expression) throw new UsageError("The expression key is missing.");
  const text = typeof expression === "function" ? toText(constant(expression)) : undefined;
  const base = text === undefined ? column(call, (expression as { block: string }).block) : column(call, text);
  const ascending = constant(found.ascending);
  return {
    name: found.name ? toText(constant(found.name)) : base.name,
    read: base.read,
    descending: found.descending ? truthy(constant(found.descending)) : ascending === undefined ? undefined : !truthy(ascending),
  };
}

const hasPattern = (spec: string) => !isBlock(spec) && !spec.startsWith("@{") && /[*?]/.test(spec);

/** 객체에서 고른 속성만 남긴다. */
function pick(call: Invocation, item: Item, specs: readonly string[], columns: readonly (Column | undefined)[], excluded: (name: string) => boolean): PsObject {
  const properties: Record<string, unknown> = {};
  for (const [i, spec] of specs.entries()) {
    const known = columns[i];
    if (known) {
      if (excluded(known.name)) continue;
      // 이름은 객체가 가진 대소문자로 보인다.
      const name = (typeof item === "string" ? undefined : propertyName(item, known.name)) ?? known.name;
      if (!Object.hasOwn(properties, name)) properties[name] = known.read(item);
      continue;
    }
    const matches = nameMatcher(spec);
    const all: Record<string, unknown> = typeof item === "string" ? { Length: item.length } : item.properties;
    for (const [name, value] of Object.entries(all)) {
      if (matches(name) && !excluded(name) && !Object.hasOwn(properties, name)) properties[name] = value;
    }
  }
  return { properties };
}

const identity = (item: Item): string =>
  typeof item === "string" ? item : JSON.stringify("value" in item ? item.value : Object.entries(item.properties));

async function selectObject(call: Invocation): Promise<number> {
  const specs = [...call.values("property"), ...call.args];
  const columns = specs.map((spec) => (hasPattern(spec) ? undefined : column(call, spec)));
  const expand = call.value("expand");
  const excludes = call.values("exclude").map(nameMatcher);
  const amount = (key: string) => (call.value(key) === undefined ? undefined : count(call.value(key)!, key));
  const [first, last, skip, skipLast] = ["first", "last", "skip", "skiplast"].map(amount);
  const indexes = call.values("index").map((v) => count(v, "index"));

  let items = readItems(call);
  if (indexes.length > 0) items = items.filter((_, i) => indexes.includes(i));
  // `-Last` 와 함께 쓴 `-Skip` 은 뒤에서부터 건너뛴다.
  else if (last !== undefined && first === undefined) {
    const end = Math.max(0, items.length - (skip ?? 0));
    items = items.slice(Math.max(0, end - last), end);
  } else {
    items = items.slice(skip ?? 0);
    if (skipLast !== undefined) items = items.slice(0, Math.max(0, items.length - skipLast));
    const { length } = items;
    if (first !== undefined || last !== undefined) items = items.filter((_, i) => i < (first ?? 0) || i >= length - (last ?? 0));
  }

  if (specs.length > 0 || excludes.length > 0) {
    if (expand !== undefined) throw new UsageError("-Property and -ExpandProperty cannot be used together here.");
    const chosen = specs.length > 0 ? specs : ["*"];
    const excluded = (name: string) => excludes.some((m) => m(name));
    items = items.map((item) => pick(call, item, chosen, specs.length > 0 ? columns : [undefined], excluded));
  }
  const seen = new Set<string>();
  let status = 0;
  for (const item of items) {
    let key: string | undefined;
    if (expand === undefined) key = identity(item);
    else {
      if (typeof item !== "string" && !("value" in item) && propertyName(item, expand) === undefined) {
        call.report(new UsageError(`Property "${expand}" cannot be found.`));
        status = 1;
        continue;
      }
      key = JSON.stringify(property(item, expand)) ?? "";
    }
    if (call.has("unique")) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    if (expand === undefined) writeItem(call, item);
    else writeValue(call, property(item, expand));
  }
  return status;
}

async function sortObject(call: Invocation): Promise<number> {
  const columns = [...call.values("property"), ...call.args].map((spec) => column(call, spec));
  const keys: Column[] = columns.length > 0 ? columns : [{ name: "", read: (item) => (typeof item === "string" ? item : sortKey(item)) }];
  const cased = call.has("case");
  const rows = readItems(call).map((item) => ({ item, values: keys.map((k) => k.read(item)) }));
  type Row = (typeof rows)[number];
  const compare = (a: Row, b: Row) => {
    for (const [i, key] of keys.entries()) {
      // 타입이 섞여 비교할 수 없으면 글자로 본다.
      let order = compareValues(a.values[i], b.values[i], cased);
      if (Number.isNaN(order)) order = compareValues(toText(a.values[i]), toText(b.values[i]), cased);
      if (order !== 0) return (key.descending ?? call.has("descending")) ? -order : order;
    }
    return 0;
  };
  let sorted = rows.sort(compare);
  if (call.has("unique")) sorted = sorted.filter((row, i) => i === 0 || compare(sorted[i - 1]!, row) !== 0);
  const top = call.value("top");
  const bottom = call.value("bottom");
  if (top !== undefined) sorted = sorted.slice(0, count(top, "Top"));
  if (bottom !== undefined) sorted = sorted.slice(Math.max(0, sorted.length - count(bottom, "Bottom")));
  for (const { item } of sorted) writeItem(call, item);
  return 0;
}

/** 속성을 주지 않으면 파일은 이름, 값은 값으로 늘어놓는다. */
const sortKey = (item: PsObject): unknown => ("value" in item ? item.value : (property(item, "Name") ?? toText(item)));

export function registerObject(registry: CommandRegistry): void {
  const option = (key: string, value: boolean, ...powershell: string[]) => ({ key, value, powershell });
  registry.register({ names: { powershell: ["Where-Object"] }, raw: true, noGlob: true, run: whereObject });
  registry.register({
    names: { powershell: ["Select-Object"] },
    options: [
      option("property", true, "-Property"),
      option("expand", true, "-ExpandProperty"),
      option("exclude", true, "-ExcludeProperty"),
      option("first", true, "-First"),
      option("last", true, "-Last"),
      option("skip", true, "-Skip"),
      option("skiplast", true, "-SkipLast"),
      option("index", true, "-Index"),
      option("unique", false, "-Unique"),
      option("wait", false, "-Wait"),
    ],
    noGlob: true,
    run: selectObject,
  });
  registry.register({
    names: { powershell: ["Sort-Object"] },
    options: [
      option("property", true, "-Property"),
      option("descending", false, "-Descending"),
      option("unique", false, "-Unique"),
      option("case", false, "-CaseSensitive"),
      option("culture", true, "-Culture"),
      option("top", true, "-Top"),
      option("bottom", true, "-Bottom"),
      option("stable", false, "-Stable"),
    ],
    noGlob: true,
    run: sortObject,
  });
}
