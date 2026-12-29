// `_` 폴더와 `_context-protocol`(`스펙/인터페이스.md`). hide_private 마운트의 목록과 검색에서 빼고,
// `_context-protocol` 은 직접 경로로도 막는다. 읽기는 `cfs ontology` 와 `fs_ontology` 통로로만 한다.

import { isVfsError, VfsError } from "./errors.js";
import { nfc } from "./names.js";
import type { FileSystemOps, Restored, Stat, TrashEntry } from "./ops.js";

export const ONTOLOGY = "_context-protocol";

/** `이름~id8` 로 적어도 같은 폴더다. */
export const isOntologyName = (name: string) => nfc(name).replace(/~[^~]{8}$/, "").toLowerCase() === ONTOLOGY;

const segments = (path: string) => path.split("/").filter((s) => s !== "");

export const inOntology = (path: string) => segments(path).some(isOntologyName);

function hiddenEntry(stat: Stat): boolean {
  if (isOntologyName(stat.name)) return true;
  return stat.name.startsWith("_") && (stat.kind === "dir" || stat.kind === "symlink");
}

/** root 아래에서 `_` 폴더를 지나는 경로인지. 마지막 마디는 kind 를 아는 경우에만 폴더로 본다. */
function hiddenBelow(root: string, path: string, stat?: Stat): boolean {
  if (inOntology(path)) return true;
  const rest = segments(path).slice(segments(root).length);
  const last = rest.pop();
  return rest.some((s) => s.startsWith("_")) || (last !== undefined && last.startsWith("_") && stat?.kind === "dir");
}

function guard(path: string): void {
  if (inOntology(path)) {
    throw new VfsError("EACCES", path, { detail: `${ONTOLOGY} is read only through \`cfs ontology\` or fs_ontology` });
  }
}

/** 경로 인자의 자리. symlink(target, path) 와 rename, copy 는 둘 다 경로다. */
const PATH_ARGS: Record<string, number[]> = {
  stat: [0], readdir: [0], read: [0], write: [0], create: [0], mkdir: [0], unlink: [0], rmdir: [0],
  rename: [0, 1], copy: [0, 1], symlink: [0, 1], readlink: [0], utimens: [0], search: [0], export: [0],
  versions: [0], text: [0], url: [0], upload_url: [0],
};

/**
 * 숨긴 항목만 남아 못 지운 폴더는 목록으로는 비어 보이므로 이유와 푸는 방법을 붙인다.
 * `_context-protocol` 일 수도 있어 이름과 개수는 적지 않는다.
 */
async function explainNotEmpty(ops: FileSystemOps, path: string, drive: string, error: unknown): Promise<unknown> {
  if (!isVfsError(error, "ENOTEMPTY")) return error;
  const left = await ops.readdir(path).catch(() => []);
  if (left.length === 0 || !left.every(hiddenEntry)) return error;
  return new VfsError("ENOTEMPTY", error.path, {
    detail: `only hidden folders (names starting with _) are left in it; to see them, run in the posix shell: mount -o remount,show_private ${drive}:`,
    cause: error,
  });
}

const hiddenTrash = (e: TrashEntry) => hiddenBelow("/", e.originalPath ?? e.name, e.folder ? ({ kind: "dir" } as Stat) : undefined);

export function hidePrivate(ops: FileSystemOps, drive: string): FileSystemOps {
  return new Proxy(ops, {
    get(target, name) {
      const value = Reflect.get(target, name);
      if (typeof value !== "function") return value;
      const call = (...args: unknown[]) => (value as Function).apply(target, args);
      return async (...args: unknown[]) => {
        for (const i of PATH_ARGS[name as string] ?? []) guard(String(args[i]));
        if (name === "readdir") return ((await call(...args)) as Stat[]).filter((s) => !hiddenEntry(s));
        if (name === "rmdir") {
          return call(...args).catch(async (error: unknown) => {
            throw await explainNotEmpty(target, String(args[0]), drive, error);
          });
        }
        if (name === "search") {
          const hits = (await call(...args)) as { path: string; stat: Stat }[];
          return hits.filter((hit) => !hiddenBelow(String(args[0]), hit.path, hit.stat));
        }
        if (name === "trash_list") {
          return ((await call(...args)) as TrashEntry[]).filter((e) => !hiddenTrash(e));
        }
        if (name === "changes") {
          const found = (await call(...args)) as { changes: { path?: string }[] };
          return { ...found, changes: found.changes.filter((c) => c.path === undefined || !hiddenBelow("/", c.path)) };
        }
        if (name === "restore") {
          // id 로 바로 부르면 경로 검사를 지나치므로 휴지통 목록에서 원래 자리를 본다.
          const entry = (await target.trash_list?.())?.find((e) => e.id === args[0]);
          if (entry) guard(entry.originalPath ?? entry.name);
          const restored = (await call(...args)) as Restored;
          const left = restored.remaining;
          if (!left) return restored;
          const remaining = left.filter((e) => !hiddenTrash(e));
          return { ...restored, remaining, ...(remaining.length < left.length ? { hiddenRemaining: true } : {}) };
        }
        return call(...args);
      };
    },
  });
}
