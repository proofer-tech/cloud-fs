// 와일드카드 `*`, `?`, `[...]`, `**`. 패턴에서 따옴표로 감싼 글자는 앞에 `\` 를 붙여 표시한다.

import { isVfsError } from "../vfs/errors.js";
import { nfc } from "../vfs/names.js";
import type { Stat } from "../vfs/ops.js";
import type { CfsPath } from "../vfs/path.js";
import type { ShellFs } from "./fs.js";

export const escapeGlob = (text: string) => text.replace(/[*?[\]\\]/g, "\\$&");
const unescapeGlob = (text: string) => text.replace(/\\(.)/gs, "$1");

const CLASSES: Record<string, string> = {
  alnum: "\\p{L}\\p{N}",
  alpha: "\\p{L}",
  digit: "0-9",
  lower: "\\p{Ll}",
  upper: "\\p{Lu}",
  space: "\\s",
  punct: "\\p{P}\\p{S}",
};

const literal = (c: string) => c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const inClass = (c: string) => (/[\\\]\[^-]/.test(c) ? `\\${c}` : c);

/** 마디 하나를 정규식으로 바꾼다. 와일드카드가 하나도 없으면 undefined. */
export function segmentRegExp(pattern: string, ignoreCase = false): RegExp | undefined {
  const chars = [...nfc(pattern)];
  let source = "";
  let wild = false;

  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    if (c === "\\" && i + 1 < chars.length) {
      source += literal(chars[++i]!);
    } else if (c === "*") {
      wild = true;
      source += ".*";
    } else if (c === "?") {
      wild = true;
      source += ".";
    } else if (c === "[") {
      const bracket = readBracket(chars, i);
      if (bracket) {
        wild = true;
        source += bracket.source;
        i = bracket.end;
      } else {
        source += "\\[";
      }
    } else {
      source += literal(c);
    }
  }
  if (!wild) return undefined;
  try {
    return new RegExp(`^${source}$`, ignoreCase ? "isu" : "su");
  } catch {
    // `[z-a]` 같은 잘못된 범위는 bash 처럼 아무것도 맞지 않는다.
    return /(?!)/u;
  }
}

function readBracket(chars: string[], start: number): { source: string; end: number } | undefined {
  let i = start + 1;
  const negated = chars[i] === "!" || chars[i] === "^";
  if (negated) i++;
  let body = "";
  for (let first = true; i < chars.length; i++, first = false) {
    let c = chars[i]!;
    if (c === "]" && !first) return { source: `[${negated ? "^" : ""}${body}]`, end: i };
    const named = c === "[" ? /^\[:([a-z]+):\]/.exec(chars.slice(i, i + 10).join("")) : null;
    if (named && CLASSES[named[1]!]) {
      body += CLASSES[named[1]!];
      i += named[0].length - 1;
      continue;
    }
    if (c === "\\" && i + 1 < chars.length) c = chars[++i]!;
    else if (c === "-" && !first && chars[i + 1] !== "]") {
      body += "-";
      continue;
    }
    body += inClass(c);
  }
  return undefined;
}

interface Match {
  /** 사용자가 적은 꼴을 이어 쓴 경로. 아직 마디가 없으면 undefined. */
  path: string | undefined;
  kind?: Stat["kind"];
}

/**
 * 맞는 것이 없으면 undefined. windows(cmd, PowerShell)는 대소문자를 가리지 않고, `**` 와
 * 점으로 시작하는 이름을 따로 다루지 않는다.
 */
export async function expandGlob(
  pattern: string,
  fs: ShellFs,
  resolve: (path: string) => CfsPath,
  windows = false,
): Promise<string[] | undefined> {
  // cmd 의 `*.*` 는 확장자 없는 이름도 맞는다.
  const segments = pattern.split("/").map((s) => (windows ? (s === "*.*" ? "*" : s.replace(/\*{2,}/g, "*")) : s));
  if (!segments.some((s) => segmentRegExp(s))) return undefined;

  const list = async (dir: string | undefined): Promise<{ name: string; kind: Stat["kind"] }[]> => {
    let entries: Stat[];
    try {
      // 끝에 `/` 를 붙여야 `G:` 가 드라이브의 현재 위치가 아니라 루트로 읽힌다.
      entries = await fs.readdir(resolve(dir === undefined ? "." : `${dir}/`));
    } catch (error) {
      // 읽을 수 없는 자리는 맞는 것이 없는 것이다. 서비스 오류는 숨기지 않는다.
      if (isVfsError(error, "ENOENT") || isVfsError(error, "ENOTDIR") || isVfsError(error, "EAMBIGUOUS")) return [];
      throw error;
    }
    const count = new Map<string, number>();
    for (const e of entries) count.set(nfc(e.name), (count.get(nfc(e.name)) ?? 0) + 1);
    return entries
      .map((e) => ({
        // 같은 이름이 여럿이면 고를 수 있는 꼴로 돌려준다.
        name: count.get(nfc(e.name))! > 1 ? `${e.name}~${e.id.slice(0, 8)}` : e.name,
        kind: e.kind,
      }))
      .sort((a, b) => {
        // cmd 와 PowerShell 은 대소문자를 가리지 않고 늘어놓는다.
        const [x, y] = windows ? [a.name.toLowerCase(), b.name.toLowerCase()] : [a.name, b.name];
        return x < y ? -1 : x > y ? 1 : 0;
      });
  };

  // 적은 `/` 를 그대로 살린다(`/g/*`, `cfs://G/*`).
  const join = (dir: string | undefined, name: string) => (dir === undefined ? name : `${dir}/${name}`);

  /** 폴더 아래 전부. 숨김 항목은 빼고 바로가기는 따라 들어가지 않는다. */
  const descend = async (dir: string | undefined): Promise<Match[]> => {
    const found: Match[] = [];
    for (const entry of await list(dir)) {
      if (entry.name.startsWith(".")) continue;
      const path = join(dir, entry.name);
      found.push({ path, kind: entry.kind });
      if (entry.kind === "dir") found.push(...(await descend(path)));
    }
    return found;
  };

  let matches: Match[] = [{ path: undefined, kind: "dir" }];
  for (const [index, segment] of segments.entries()) {
    const last = index === segments.length - 1;
    if (segment === "") {
      // 끝의 `/` 는 폴더만 남긴다.
      if (last) matches = matches.filter((m) => m.kind === "dir");
      matches = matches.map((m) => ({ ...m, path: join(m.path, "") }));
      continue;
    }
    const next: Match[] = [];
    for (const match of matches) {
      if (segment === "**") {
        const below = await descend(match.path);
        // `a/**` 는 `a/` 자신도 포함한다.
        if (!last) next.push(match, ...below.filter((m) => m.kind === "dir"));
        else next.push(...(match.path === undefined ? [] : [{ path: join(match.path, ""), kind: match.kind }]), ...below);
        continue;
      }
      const regexp = segmentRegExp(segment, windows);
      if (!regexp) {
        const path = join(match.path, unescapeGlob(segment));
        // 와일드카드 뒤의 고정 이름은 있는 것만 남긴다. 앞쪽 고정 마디는 그대로 잇는다.
        if (!segments.slice(0, index).some((s) => segmentRegExp(s))) next.push({ path, kind: "dir" });
        else {
          try {
            next.push({ path, kind: (await fs.stat(resolve(path))).kind });
          } catch (error) {
            if (!isVfsError(error, "ENOENT") && !isVfsError(error, "ENOTDIR")) throw error;
          }
        }
        continue;
      }
      for (const entry of await list(match.path)) {
        if (!windows && entry.name.startsWith(".") && !segment.startsWith(".")) continue;
        if (regexp.test(nfc(entry.name))) next.push({ path: join(match.path, entry.name), kind: entry.kind });
      }
    }
    matches = next;
  }

  const paths = [...new Set(matches.map((m) => m.path!))];
  return paths.length > 0 ? paths : undefined;
}
