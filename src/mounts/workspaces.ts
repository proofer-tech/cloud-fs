// 마운트 루트의 `CONTEXT.md` 가 `ws_access: cloud-fs` 를 선언했는지 판정한다(`스펙/인터페이스.md` 워크스페이스 안내).
// 읽기만 하고, 읽지 못하거나 frontmatter 가 깨졌으면 워크스페이스로 보지 않는다.

import type { Mount } from "../store/mounts.js";
import { isVfsError } from "../vfs/errors.js";
import { nfc } from "../vfs/names.js";
import type { MountEntry, UserMountTable } from "./resolver.js";

/** 판정 결과를 두는 곳. 키는 마운트 원본이라 같은 문자에 다른 원본을 붙이면 다시 판정한다. */
export interface WorkspaceMarks {
  read(): Promise<Record<string, boolean>>;
  add(marks: Record<string, boolean>): Promise<void>;
}

/** frontmatter 만 필요하므로 앞부분만 읽는다. */
const HEAD_BYTES = 64 * 1024;
/** 서비스가 답하지 않아도 initialize 와 mount 가 이 시간 안에 이어진다. */
const TIMEOUT_MS = 5_000;

/** 따옴표와 줄 끝 주석을 벗긴다. 닫히지 않은 따옴표처럼 읽을 수 없는 값은 undefined. */
function scalar(raw: string): string | undefined {
  const value = raw.trim();
  if (value.startsWith('"')) {
    const quoted = /^("(?:[^"\\]|\\.)*")\s*(?:\s#.*)?$/.exec(value);
    if (!quoted) return undefined;
    try {
      return JSON.parse(quoted[1]!) as string;
    } catch {
      return undefined;
    }
  }
  if (value.startsWith("'")) return /^'((?:[^']|'')*)'\s*(?:\s#.*)?$/.exec(value)?.[1]!.replaceAll("''", "'");
  return value.replace(/(^|\s)#.*$/, "").trim();
}

/** 맨 위 단계의 `키: 값` 만 읽는다. frontmatter 가 없거나 깨졌으면 undefined. */
export function frontmatter(text: string): Map<string, string> | undefined {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trimEnd() !== "---") return undefined;
  const end = lines.findIndex((line, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(line));
  if (end < 0) return undefined;
  const found = new Map<string, string>();
  for (const line of lines.slice(1, end)) {
    // 들여쓴 줄과 목록은 앞 키의 값이다.
    if (/^(\s|#|- |-$|[\]}]|$)/.test(line)) continue;
    const pair = /^([^\s:#][^:]*):(?:\s+(.*))?$/.exec(line);
    if (!pair) return undefined;
    const key = scalar(pair[1]!);
    const value = scalar(pair[2] ?? "");
    if (key === undefined || value === undefined || found.has(key)) return undefined;
    found.set(key, value);
  }
  return found;
}

/** `gdrive:/폴더` 처럼 드라이브 이름을 생략한 원본은 마운트 표에 적히는 이름(`My Drive/폴더`)으로 바꾼다. */
function sameSource(declared: string, mount: Mount): boolean {
  const [, service, spec] = /^([A-Za-z]+)(?::(.*))?$/s.exec(declared) ?? [];
  if (service?.toLowerCase() !== mount.service) return false;
  const parts = (spec ?? "").split(/[\\/]/).filter(Boolean);
  if (parts.length === 0 || /^[\\/]/.test(spec!)) parts.unshift(mount.service === "gdrive" ? "My Drive" : "OneDrive");
  const key = (name: string) => nfc(name).toLowerCase();
  return key(parts.join("/")) === key(mount.root.name);
}

export function declaresWorkspace(text: string, mount: Mount): boolean {
  const fields = frontmatter(text);
  if (fields?.get("ws_access") !== "cloud-fs") return false;
  const source = fields.get("ws_access_source");
  return !source || sameSource(source, mount);
}

const markKey = ({ service, root }: Mount) => JSON.stringify([service, root.driveId ?? "", root.folderId ?? "", root.name]);

/** 판정하지 못했으면 undefined. 연결이 끊긴 계정처럼 나중에 풀릴 수 있어 기억하지 않는다. */
async function inspect(table: UserMountTable, entry: MountEntry, workspace: string | undefined): Promise<boolean | undefined> {
  try {
    const ops = await table.get(entry.drive, workspace);
    if (!ops) return undefined;
    return declaresWorkspace(new TextDecoder().decode(await ops.read("/CONTEXT.md", 0, HEAD_BYTES)), entry);
  } catch (error) {
    // 파일이 없거나 폴더, 네이티브 문서다.
    return isVfsError(error) && ["ENOENT", "EISDIR", "EINVAL"].includes(error.code) ? false : undefined;
  }
}

async function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => (timer = setTimeout(resolve, ms, undefined)));
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** context-protocol 워크스페이스로 판정된 드라이브. 판정에 실패해도 던지지 않는다. */
export async function contextWorkspaces(
  table: UserMountTable,
  workspace?: string,
  marks?: WorkspaceMarks,
  timeoutMs = TIMEOUT_MS,
): Promise<string[]> {
  try {
    const entries = await table.entries(workspace);
    if (entries.length === 0) return [];
    const known = (await marks?.read()) ?? {};
    const fresh: Record<string, boolean> = {};
    const found = await Promise.all(
      entries.map(async (entry) => {
        const key = markKey(entry);
        if (Object.hasOwn(known, key)) return known[key]!;
        const verdict = await within(inspect(table, entry, workspace), timeoutMs);
        if (verdict !== undefined) fresh[key] = verdict;
        return verdict ?? false;
      }),
    );
    if (marks && Object.keys(fresh).length > 0) await marks.add(fresh).catch((error) => console.error(error));
    return entries.filter((_, i) => found[i]).map((entry) => entry.drive);
  } catch (error) {
    if (!isVfsError(error)) console.error(error);
    return [];
  }
}

export const workspaceNotice = (drive: string) =>
  `${drive}: is a context-protocol workspace. Read ${drive}:/CONTEXT.md first; use cloud-fs only for it.`;
