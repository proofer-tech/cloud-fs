import { VfsError } from "./errors.js";

export interface Named {
  name: string;
  id: string;
}

export function nfc(name: string): string {
  return name.normalize("NFC");
}

function fold(name: string): string {
  return nfc(name).toLowerCase();
}

/** 정확히 맞는 이름을 먼저 보고, 없으면 대소문자를 무시해 한 번 더 본다. */
function matching<T extends Named>(entries: readonly T[], name: string): T[] {
  const exact = entries.filter((e) => nfc(e.name) === nfc(name));
  if (exact.length > 0) return exact;
  return entries.filter((e) => fold(e.name) === fold(name));
}

function only<T extends Named>(found: T[], path: string): T | undefined {
  if (found.length > 1) {
    throw new VfsError("EAMBIGUOUS", path, { candidates: found.map(({ name, id }) => ({ name, id })) });
  }
  return found[0];
}

/**
 * 한 폴더의 자식 가운데 이름 하나를 고른다. 없으면 undefined, 둘 이상이면 EAMBIGUOUS.
 * 그 이름의 항목이 없으면 `이름~<id 앞 8자>` 꼴로 한 번 더 본다.
 */
export function findByName<T extends Named>(entries: readonly T[], name: string, path: string): T | undefined {
  const found = matching(entries, name);
  if (found.length > 0) return only(found, path);

  const suffixed = /^(.+)~([^~]{8})$/s.exec(name);
  if (!suffixed) return undefined;
  const [, base, id8] = suffixed;
  // id 로 먼저 좁혀야 `A~id` 와 `a~id` 의 대소문자가 어긋나도 고를 수 있다.
  const byId = entries.filter((e) => e.id.startsWith(id8!));
  return only(matching(byId, base!), path);
}

/** 새로 만들거나 바꿔 붙일 이름을 검사하고 NFC 로 돌려준다. */
export function checkNewName(name: string, path: string): string {
  if (name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\0")) {
    throw new VfsError("EINVAL", path);
  }
  return nfc(name);
}

/** cloud-fs 는 같은 이름을 만들지 않는다. 대소문자만 다른 이름도 같은 이름으로 본다. */
export function assertNameFree(entries: readonly Named[], name: string, path: string, selfId?: string): void {
  if (entries.some((e) => e.id !== selfId && fold(e.name) === fold(name))) {
    throw new VfsError("EEXIST", path);
  }
}

/** 충돌 복사본 이름: `보고서.md` 면 `보고서 (1).md`, 있으면 (2), (3) 순이다. */
export function copyName(name: string, taken: readonly Named[]): string {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  const used = new Set(taken.map((e) => fold(e.name)));
  for (let n = 1; ; n++) {
    const candidate = `${stem} (${n})${ext}`;
    if (!used.has(fold(candidate))) return candidate;
  }
}

const WINDOWS_UNUSABLE = /[\\:*?"<>|]/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** cmd 방언 출력에서는 윈도우에서 못 쓰는 이름을 따옴표로 감싼다. */
export function quoteForCmd(name: string): string {
  return WINDOWS_UNUSABLE.test(name) || WINDOWS_RESERVED.test(name) ? `"${name}"` : name;
}
