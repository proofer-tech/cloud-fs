// cmd 의 `for`. 본문은 한 번만 파싱하고, 돌 때마다 변수 자리를 값으로 바꾼다. 값은 다시
// 파싱하지 않으므로 이름의 `&` 나 `>` 가 명령이 되지 않는다.

import { isVfsError } from "../vfs/errors.js";
import { formatPath, type CfsPath } from "../vfs/path.js";
import type { Stat } from "../vfs/ops.js";
import type { ForLoop, Script, SimpleCommand, Word } from "./ast.js";
import { LOOP_REFERENCE } from "./cmd.js";
import { expandValue, globText, type ExpandContext } from "./expand.js";
import { follow } from "./fs.js";
import { literalOf } from "./grammar.js";
import { UsageError } from "./registry.js";

/** `for` 하나가 도는 횟수의 상한. */
const MAX_ITERATIONS = 100_000;

interface Value {
  text: string;
  /** 따옴표로 적은 항목. cmd 는 `%I` 에 따옴표가 남고 `%~I` 가 뗀다. */
  quoted: boolean;
}

export async function iterate(loop: ForLoop, context: ExpandContext, run: (body: Script) => Promise<void>): Promise<void> {
  let count = 0;
  for await (const value of values(loop, context)) {
    if (++count > MAX_ITERATIONS) throw new UsageError(`for: too many iterations (limit ${MAX_ITERATIONS})`);
    await run(await substitute(loop.body, loop.variable, value, context));
  }
}

async function* values(loop: ForLoop, context: ExpandContext): AsyncGenerator<Value> {
  const items = loop.set.map((word) => ({
    text: expandValue(word, context),
    quoted: word.some((part) => part.kind === "text" && part.quoted),
  }));
  if (loop.kind === "range") {
    const [start, step, end] = items.map((item) => Number(item.text));
    if (items.length !== 3 || ![start, step, end].every(Number.isInteger)) throw new UsageError("for /l: expected (start,step,end)");
    for (let n = start!; step! < 0 ? n >= end! : n <= end!; n += step!) yield { text: String(n), quoted: false };
    return;
  }

  const roots = loop.recurse ? folders(context.resolve(expandValue(loop.recurse, context)), context) : [undefined];
  for await (const root of roots) {
    for (const item of items) {
      // `/r` 은 폴더마다 목록을 맞추고 전체 경로를 준다.
      const prefix = root ? `${formatPath(root, "cmd").replace(/\\$/, "")}\\` : "";
      const text = `${prefix}${item.text}`;
      if (!/[*?]/.test(item.text)) {
        yield { text, quoted: item.quoted };
        continue;
      }
      const matches = await globText(text, text.replaceAll("\\", "/"), context);
      for (const match of matches) {
        // 폴더를 가리키는 바로가기는 폴더로 본다.
        const stat = await optionalStat(context.resolve(match), context, true);
        if (!stat || (stat.kind === "dir") !== (loop.kind === "dirs")) continue;
        yield { text: match, quoted: false };
      }
    }
  }
}

async function* folders(root: CfsPath, context: ExpandContext): AsyncGenerator<CfsPath> {
  const entries = await context.fs.readdir(root);
  yield root;
  for (const entry of entries) {
    if (entry.kind !== "dir") continue;
    yield* folders({ ...root, segments: [...root.segments, entry.name], trailingSlash: false }, context);
  }
}

async function optionalStat(path: CfsPath, context: ExpandContext, followLink = false): Promise<Stat | undefined> {
  try {
    return followLink ? await context.fs.at(path, follow) : await context.fs.stat(path);
  } catch (error) {
    if (isVfsError(error, "ENOENT") || isVfsError(error, "ENOTDIR")) return undefined;
    throw error;
  }
}

const two = (n: number) => String(n).padStart(2, "0");

/** `%~` 수식. 순서는 cmd 처럼 속성, 시각, 크기, 경로다. */
async function modify(text: string, modifiers: string, context: ExpandContext): Promise<string> {
  if (modifiers === "") return text;
  const path = context.resolve(text);
  const full = formatPath(path, "cmd");
  const name = path.segments.at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  const out: string[] = [];
  const stat = /[atz]/.test(modifiers) ? await optionalStat(path, context) : undefined;
  if (modifiers.includes("a") && stat) out.push(`${stat.kind === "dir" ? "d" : "-"}${stat.readOnly ? "r" : "-"}${stat.kind === "dir" ? "-" : "a"}------`);
  if (modifiers.includes("t") && stat) {
    const d = new Date(stat.mtime);
    const hour = d.getUTCHours();
    out.push(`${two(d.getUTCMonth() + 1)}/${two(d.getUTCDate())}/${d.getUTCFullYear()} ${two(hour % 12 || 12)}:${two(d.getUTCMinutes())} ${hour < 12 ? "AM" : "PM"}`);
  }
  if (modifiers.includes("z") && stat) out.push(String(stat.size));

  // 서비스에는 8.3 짧은 이름이 없어 `s` 는 긴 이름을 준다.
  const all = modifiers.includes("f") || (modifiers.includes("s") && !/[dpnx]/.test(modifiers));
  const drive = full.slice(0, full.indexOf("\\"));
  const directory = full.slice(drive.length, full.length - name.length);
  const parts =
    (all || modifiers.includes("d") ? drive : "") +
    (all || modifiers.includes("p") ? directory : "") +
    (all || modifiers.includes("n") ? (dot < 0 ? name : name.slice(0, dot)) : "") +
    (all || modifiers.includes("x") ? (dot < 0 ? "" : name.slice(dot)) : "");
  if (/[fdpnxs]/.test(modifiers)) out.push(parts);
  return out.join(" ");
}

async function substitute(script: Script, variable: string, value: Value, context: ExpandContext): Promise<Script> {
  const word = async (source: Word, echo: boolean): Promise<Word> => {
    const out: Word = [];
    for (const part of source) {
      const found = part.kind === "var" ? LOOP_REFERENCE.exec(part.name) : null;
      if (!found || found[3] !== variable) {
        out.push(part);
        continue;
      }
      const [, modifiers, tilde] = found;
      const text = tilde ? await modify(value.text, modifiers ?? "", context) : value.quoted && echo ? `"${value.text}"` : value.text;
      out.push({ kind: "text", value: text, quoted: true });
    }
    return out;
  };
  const words = async (list: Word[], echo: boolean) => {
    const out: Word[] = [];
    for (const item of list) out.push(await word(item, echo));
    return out;
  };
  const command = async (source: SimpleCommand): Promise<SimpleCommand> => {
    const echo = source.words[0] !== undefined && /^echo/i.test(literalOf(source.words[0]) ?? "");
    const redirects: SimpleCommand["redirects"] = [];
    for (const r of source.redirects) redirects.push(r.kind === "file" ? { ...r, target: await word(r.target, false) } : r);
    const { loop, block, branch } = source;
    const nested = (body: Script) => substitute(body, variable, value, context);
    return {
      ...source,
      words: await words(source.words, echo),
      redirects,
      ...(block ? { block: await nested(block) } : {}),
      ...(branch
        ? { branch: { then: await nested(branch.then), ...(branch.else ? { else: await nested(branch.else) } : {}) } }
        : {}),
      ...(loop
        ? {
            loop: {
              ...loop,
              set: await words(loop.set, false),
              ...(loop.recurse ? { recurse: await word(loop.recurse, false) } : {}),
              body: await nested(loop.body),
            },
          }
        : {}),
    };
  };
  const pipeline = async (source: SimpleCommand[]) => {
    const out: SimpleCommand[] = [];
    for (const item of source) out.push(await command(item));
    return out;
  };
  const out: Script = [];
  for (const list of script) {
    const rest: Script[number]["rest"] = [];
    for (const next of list.rest) rest.push({ op: next.op, pipeline: await pipeline(next.pipeline) });
    out.push({ first: await pipeline(list.first), rest });
  }
  return out;
}
