// 원드라이브, SharePoint 문서 라이브러리 어댑터. `어댑터/원드라이브.md` 구현표를 따른다.
// 마운트 하나에 인스턴스 하나이고 요청마다 새로 만든다.

import { extract, extractKind } from "../../extract/extract.js";
import type { MountRoot } from "../../store/mounts.js";
import type { TrashRecord, TrashStore } from "../../store/trash.js";
import { VfsError, type Errno } from "../../vfs/errors.js";
import { checkNewName, copyName, nfc } from "../../vfs/names.js";
import type {
  OptionalOps,
  Quota,
  RequiredOps,
  Restored,
  SearchHit,
  ServiceOps,
  Stat,
  TextResult,
  TrashEntry,
  UploadTarget,
  WriteResult,
} from "../../vfs/ops.js";
import { CHUNK, GraphClient, GraphError, itemPath, SIMPLE_UPLOAD_LIMIT, UNUSABLE, type DriveItem } from "./client.js";

export interface OneDriveOptions {
  root: MountRoot;
  accessToken(): Promise<string>;
  /** 지운 것의 기록. */
  trash: TrashStore;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** 서버 쪽 복사를 기다리는 한도. */
const COPY_WAIT_MS = 50_000;

/** 업로드 세션에 PUT 한 번으로 보낼 수 있는 한도. */
const MAX_PUT = 60 * 1024 * 1024;

/** 부모를 거슬러 올라갈 때 한꺼번에 보내는 요청 수. */
const PARENT_BATCH = 20;

const CONFLICT = "@microsoft.graph.conflictBehavior";

const split = (path: string) => path.split("/").filter((p) => p !== "");
const join = (parts: string[]) => "/" + parts.join("/");
const fold = (name: string) => nfc(name).toLowerCase();
/** Graph 는 개인 원드라이브의 같은 id 를 응답마다 다른 대소문자로 주기도 한다. 비교할 때만 쓴다. */
const idKey = (id: string) => id.toLowerCase();
/** 내용이 바뀔 때만 달라지는 cTag 를 판으로 쓴다. 이름 바꾸기는 쓰기 충돌이 아니다. */
const versionOf = (item: DriveItem) => item.cTag ?? item.eTag ?? "";

const decoded = (path: string) => {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
};

/** 드라이브 루트부터의 경로. 드라이브 루트는 빈 문자열이다. */
function drivePath(item: DriveItem): string {
  const parent = item.parentReference?.path;
  if (parent === undefined) return "";
  return `${decoded(parent.slice(parent.indexOf("root:") + 5))}/${item.name}`;
}

const trashEntry = (r: TrashRecord, root: string): TrashEntry => ({
  id: r.id,
  name: r.name,
  originalPath: r.drivePath.slice(root.length),
  trashedAt: r.trashedAt,
  ...(r.folder ? { folder: true } : {}),
});

const inside = (path: string, root: string) => fold(path).startsWith(`${fold(root)}/`);

/** OneDrive 가 받지 않는 이름은 보내기 전에 거절한다. */
function newName(name: string, path: string): string {
  const valid = checkNewName(name, path);
  if (UNUSABLE.test(valid) || valid !== valid.trim() || valid.endsWith(".")) {
    throw new VfsError("EINVAL", path, {
      detail: 'OneDrive names cannot contain " * : < > ? \\ | or start or end with a space, or end with a period',
    });
  }
  return valid;
}

/** 경로의 마지막 마디. */
interface Place {
  parent: DriveItem;
  name: string;
  found?: DriveItem;
}

type Implemented = "copy" | "utimens" | "symlink" | "readlink" | "search" | "export" | "trash_list" | "restore" | "quota";

export class OneDriveAdapter implements RequiredOps, Pick<OptionalOps, Implemented>, ServiceOps {
  private readonly graph: GraphClient;
  private readonly driveId: string;
  private readonly rootId: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: TrashStore;
  /** readdir 에서 본 폴더의 id. 아래로 내려갈 때 경로를 다시 묻지 않는다. 옮기거나 지우면 비운다. */
  private readonly listed = new Map<string, string>();

  constructor(options: OneDriveOptions) {
    this.graph = new GraphClient(options.accessToken, options.fetch ?? ((input, init) => fetch(input, init)));
    const { driveId, folderId } = options.root;
    if (!driveId) throw new VfsError("EINVAL", "/", { detail: "the mount has no drive id" });
    this.driveId = driveId;
    this.rootId = folderId ?? "root";
    this.log = options.trash;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  stat(path: string): Promise<Stat> {
    return this.guard(path, async () => this.toStat(await this.entry(path), split(path).length === 0));
  }

  readdir(path: string): Promise<Stat[]> {
    return this.guard(path, async () => {
      const parts = split(path).map(nfc);
      let id = this.listed.get(join(parts));
      if (id === undefined) {
        const dir = await this.entry(path);
        this.assertDirectory(dir, path);
        id = dir.id;
      }
      const items = await this.graph.children(this.driveId, id);
      for (const item of items) {
        if (item.folder && !item.remoteItem) this.listed.set(join([...parts, nfc(item.name)]), item.id);
      }
      return items.map((item) => this.toStat(item));
    });
  }

  read(path: string, offset = 0, length?: number): Promise<Uint8Array> {
    return this.guard(path, async () => {
      if (offset < 0 || (length !== undefined && length < 0)) throw new VfsError("EINVAL", path);
      const item = await this.file(path);
      if (length === 0) return new Uint8Array();
      return this.download(item, offset, length);
    });
  }

  write(path: string, bytes: Uint8Array, ifVersion?: string): Promise<WriteResult> {
    return this.guard(path, async () => {
      const place = await this.place(path);
      if (!place.found) return { stat: this.toStat(await this.add(place, bytes, path)) };

      const current = place.found;
      this.assertWritable(current, path);
      if (ifVersion === undefined) return { stat: this.toStat(await this.overwrite(current.id, bytes)) };
      try {
        return { stat: this.toStat(await this.overwriteIfMatch(current, bytes, ifVersion)) };
      } catch (error) {
        // 412 는 세션을 만들 때, 409 는 마지막 조각을 올릴 때 그사이 바뀐 경우다.
        if (!(error instanceof GraphError && (error.status === 412 || error.status === 409))) throw error;
      }
      const siblings = await this.graph.children(this.driveId, place.parent.id);
      const name = copyName(current.name, siblings);
      const copy = await this.add({ parent: place.parent, name }, bytes, path);
      const parts = split(path);
      return {
        stat: this.toStat(copy),
        conflict: { path: join(parts), copyPath: join([...parts.slice(0, -1), name]) },
      };
    });
  }

  create(path: string, bytes: Uint8Array | undefined, exclusive: boolean): Promise<Stat> {
    return this.guard(path, async () => {
      const place = await this.place(path);
      if (!place.found) return this.toStat(await this.add(place, bytes ?? new Uint8Array(), path));
      if (exclusive) throw new VfsError("EEXIST", path);
      if (place.found.folder) throw new VfsError("EISDIR", path);
      if (bytes === undefined) return this.toStat(place.found);
      this.assertWritable(place.found, path);
      return this.toStat(await this.overwrite(place.found.id, bytes));
    });
  }

  mkdir(path: string): Promise<Stat> {
    return this.guard(path, async () => {
      if (split(path).length === 0) throw new VfsError("EEXIST", path);
      const place = await this.place(path);
      if (place.found) throw new VfsError("EEXIST", path);
      const made = await this.graph.json<DriveItem>("POST", `${itemPath(this.driveId, place.parent.id)}/children`, {
        name: newName(place.name, path),
        folder: {},
        [CONFLICT]: "fail",
      });
      return this.toStat(made);
    });
  }

  rename(from: string, to: string, replace = false): Promise<void> {
    return this.guard(from, async () => {
      this.listed.clear();
      const fromParts = split(from);
      const toParts = split(to);
      if (fromParts.length === 0) throw new VfsError("EPERM", from);
      const source = await this.place(from);
      const node = source.found;
      if (!node) throw new VfsError("ENOENT", from);
      if (toParts.length === 0) throw new VfsError("EEXIST", to);
      if (toParts.length > fromParts.length && fromParts.every((p, i) => fold(p) === fold(toParts[i]!))) {
        throw new VfsError("EINVAL", to);
      }
      const target = await this.place(to);
      const replaced = target.found?.id === node.id ? undefined : target.found;

      let name: string;
      if (replaced) {
        if (!replace) throw new VfsError("EEXIST", to);
        if (replaced.folder) {
          if (!node.folder) throw new VfsError("EISDIR", to);
          if ((await this.graph.children(this.driveId, replaced.id)).length > 0) throw new VfsError("ENOTEMPTY", to);
        } else if (node.folder) {
          throw new VfsError("ENOTDIR", to);
        }
        name = replaced.name;
      } else {
        name = nfc(node.name) === target.name ? node.name : newName(target.name, to);
      }

      const change = {
        ...(name === node.name ? {} : { name }),
        ...(source.parent.id === target.parent.id ? {} : { parentReference: { id: target.parent.id } }),
      };
      if (Object.keys(change).length === 0) return;
      const move = () => this.graph.json("PATCH", itemPath(this.driveId, node.id), change);
      if (!replaced) {
        await move();
        return;
      }
      // 같은 이름 둘은 둘 수 없다. 대상을 옆 이름으로 비켜 두고, 옮긴 다음에 휴지통으로 보낸다.
      // 옮기기가 실패하면 대상의 이름을 되돌린다.
      const aside = `.cfs-replaced-${crypto.randomUUID().slice(0, 8)}-${replaced.name}`;
      await this.graph.json("PATCH", itemPath(this.driveId, replaced.id), { name: aside });
      try {
        await move();
      } catch (error) {
        await this.graph.json("PATCH", itemPath(this.driveId, replaced.id), { name: replaced.name });
        throw error;
      }
      await this.trash(replaced);
    });
  }

  unlink(path: string, batch?: string): Promise<void> {
    return this.guard(path, async () => {
      if (split(path).length === 0) throw new VfsError("EISDIR", path);
      const { found } = await this.place(path);
      if (!found) throw new VfsError("ENOENT", path);
      if (found.folder) throw new VfsError("EISDIR", path);
      await this.trash(found, batch);
    });
  }

  rmdir(path: string, batch?: string): Promise<void> {
    return this.guard(path, async () => {
      if (split(path).length === 0) throw new VfsError("EPERM", path);
      const { found } = await this.place(path);
      if (!found) throw new VfsError("ENOENT", path);
      if (!found.folder) throw new VfsError("ENOTDIR", path);
      if ((await this.graph.children(this.driveId, found.id)).length > 0) throw new VfsError("ENOTEMPTY", path);
      await this.trash(found, batch);
    });
  }

  utimens(path: string, mtime: string): Promise<void> {
    return this.guard(path, async () => {
      const time = new Date(mtime);
      if (Number.isNaN(time.getTime())) throw new VfsError("EINVAL", path);
      const item = await this.entry(path);
      this.assertNotShortcut(item, path);
      // 서버가 정하는 lastModifiedDateTime 은 못 바꾸므로 클라이언트가 정하는 fileSystemInfo 를 바꾼다.
      await this.graph.json("PATCH", itemPath(this.driveId, item.id), {
        fileSystemInfo: { lastModifiedDateTime: time.toISOString() },
      });
    });
  }

  copy(from: string, to: string): Promise<Stat> {
    return this.guard(from, async () => {
      const source = await this.file(from);
      if (split(to).length === 0) throw new VfsError("EEXIST", to);
      const place = await this.place(to);
      if (place.found) throw new VfsError("EEXIST", to);
      const name = newName(place.name, to);
      const res = await this.graph.send(`${itemPath(this.driveId, source.id)}/copy?${CONFLICT}=fail`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parentReference: { driveId: this.driveId, id: place.parent.id }, name }),
      });
      const monitor = res.headers.get("location");
      if (!monitor) throw new GraphError(0, "noLocation", "Graph did not return a copy progress URL");
      await this.finishCopy(monitor, to);
      const made = await this.graph.child(this.driveId, place.parent.id, name, to);
      if (!made) throw new VfsError("EIO", to, { detail: "the copy finished but the new file is not there" });
      return this.toStat(made);
    });
  }

  async symlink(_target: string, path: string): Promise<Stat> {
    throw new VfsError("ENOTSUP", path, { detail: "OneDrive has no symbolic links" });
  }

  async readlink(path: string): Promise<string> {
    throw new VfsError("ENOTSUP", path, { detail: "OneDrive has no symbolic links" });
  }

  private async download(item: DriveItem, offset = 0, length?: number): Promise<Uint8Array> {
    const end = length === undefined ? undefined : offset + length;
    const ranged = offset > 0 || end !== undefined;
    const headers: Record<string, string> = ranged ? { range: `bytes=${offset}-${end === undefined ? "" : end - 1}` } : {};
    try {
      // `/content` 는 미리 인증된 다운로드 주소로 넘긴다. 그 주소에는 토큰을 싣지 않는다.
      let res = await this.graph.send(`${itemPath(this.driveId, item.id)}/content`, { headers, redirect: "manual" });
      const location = res.headers.get("location");
      if (location) res = await this.graph.external(location, { headers });
      const data = new Uint8Array(await res.arrayBuffer());
      // Range 를 무시하고 전체를 주면 직접 자른다.
      return ranged && res.status === 200 ? data.slice(offset, end) : data;
    } catch (error) {
      if (error instanceof GraphError && error.status === 416) return new Uint8Array();
      throw error;
    }
  }

  search(root: string, text: string): Promise<SearchHit[]> {
    return this.guard(root, async () => {
      if (text.trim() === "") throw new VfsError("EINVAL", root, { detail: "search text is empty" });
      const dir = await this.entry(root);
      this.assertDirectory(dir, root);
      const query = encodeURIComponent(text.replaceAll("'", "''"));
      const found = await this.graph.list<DriveItem>(`${itemPath(this.driveId, dir.id)}/search(q='${query}')`);
      // 다른 드라이브의 공유 항목이 섞여 온다.
      const mine = found.filter((i) => idKey(i.parentReference?.driveId ?? this.driveId) === idKey(this.driveId));
      const base = split(root).map(nfc);
      return (await this.locate(mine, dir)).map(({ item, parts }) => ({
        path: join([...base, ...parts]),
        stat: this.toStat(item),
      }));
    });
  }

  /** 원드라이브에는 네이티브 문서가 없다. 구글에서 일반 파일을 내보낼 때와 같이 거절한다. */
  export(path: string, _format: string): Promise<Uint8Array> {
    return this.guard(path, async () => {
      await this.file(path);
      throw new VfsError("EINVAL", path, { detail: "OneDrive has no native documents; copy the file as is" });
    });
  }

  /** cloud-fs 로 마운트 루트 아래에서 지운 것만 보인다. 최근 것부터다. */
  trash_list(): Promise<TrashEntry[]> {
    return this.guard("/", async () => {
      const { root, records } = await this.records();
      return records.reverse().map((r) => trashEntry(r, root));
    });
  }

  /** Graph 의 restore 는 개인 원드라이브만 된다. 폴더를 주면 함께 지운 안의 항목도 되돌린다. */
  restore(id: string): Promise<Restored> {
    return this.guard(id, async () => {
      const { root, records } = await this.records();
      const record = records.find((r) => r.id === id);
      if (!record) throw new VfsError("ENOENT", id, { detail: "not in the trash of this mount" });
      const path = record.drivePath.slice(root.length);
      const drive = await this.drive();
      if (drive.driveType !== "personal") {
        throw new VfsError("ENOTSUP", path, {
          detail: `cloud-fs cannot restore from work or school drives yet; use the recycle bin on the web${drive.webUrl ? `: ${drive.webUrl}` : ""}`,
        });
      }
      const parent = await this.visible(record.parentId);
      if (!parent) throw new VfsError("ENOENT", path, { detail: "parent folder is in the trash" });
      const parentPath = drivePath(parent);
      if (fold(parentPath) !== fold(root) && !inside(parentPath, root)) {
        throw new VfsError("ENOENT", path, { detail: "the parent folder has moved out of this mount" });
      }
      if (await this.graph.child(this.driveId, parent.id, record.name, path)) throw new VfsError("EEXIST", path);
      await this.undelete(record, parent.id);
      const remaining = await this.restoreInside(record, records, root);
      const stat = this.toStat(await this.graph.get<DriveItem>(itemPath(this.driveId, id)));
      return remaining.length > 0 ? { ...stat, remaining } : stat;
    });
  }

  private async undelete(record: TrashRecord, parentId: string): Promise<void> {
    try {
      // 이름을 함께 보낸다. 덮어쓰며 비켜 둔 항목은 지금 이름이 원래 이름과 다르다.
      await this.graph.json("POST", `${itemPath(this.driveId, record.id)}/restore`, {
        parentReference: { id: parentId },
        name: record.name,
      });
    } catch (error) {
      // 휴지통에서 이미 비워졌다.
      if (error instanceof GraphError && error.status === 404) await this.log.remove(this.driveId, record.id);
      throw error;
    }
    await this.log.remove(this.driveId, record.id);
  }

  /**
   * Graph 는 폴더를 되돌려도 따로 지운 안의 항목은 휴지통에 둔다. 같은 batch 로 지운 것만 위에서부터
   * 되돌린다. 그 전에 따로 지운 것은 건드리지 않는다. 하나가 안 되면 그 아래까지 남긴 것으로 알린다.
   */
  private async restoreInside(top: TrashRecord, records: TrashRecord[], root: string) {
    const remaining: NonNullable<Restored["remaining"]> = [];
    if (!top.batch) return remaining;
    const queue: { id: string; reason?: string }[] = [{ id: top.id }];
    for (const folder of queue) {
      for (const record of records) {
        if (record.batch !== top.batch || idKey(record.parentId) !== idKey(folder.id)) continue;
        let { reason } = folder;
        if (reason === undefined) {
          try {
            await this.undelete(record, folder.id);
          } catch (error) {
            reason = (error as Error).message;
          }
        }
        if (reason !== undefined) remaining.push({ ...trashEntry(record, root), reason });
        queue.push({ id: record.id, reason: reason === undefined ? undefined : "its parent folder was not restored" });
      }
    }
    return remaining;
  }

  quota(): Promise<Quota> {
    return this.guard("/", async () => {
      const { quota } = await this.drive();
      if (quota?.used === undefined) throw new VfsError("ENOTSUP", "/", { detail: "OneDrive did not report quota" });
      return { used: quota.used, ...(quota.total ? { total: quota.total } : {}) };
    });
  }

  text(path: string): Promise<TextResult> {
    return this.guard(path, async () => {
      const item = await this.file(path);
      const kind = extractKind({ name: item.name, mimeType: item.file?.mimeType ?? "" });
      if (!kind) throw new VfsError("EINVAL", path, { detail: "only PDF, docx, xlsx, pptx and hwpx text can be extracted" });
      const data = await this.download(item);
      try {
        return await extract(kind, data);
      } catch (error) {
        throw new VfsError("EIO", path, { detail: `cannot read this ${kind}: ${(error as Error).message}`, cause: error });
      }
    });
  }

  url(path: string): Promise<string> {
    return this.guard(path, async () => {
      const item = await this.entry(path);
      const link = item.remoteItem?.webUrl ?? item.webUrl;
      if (!link) throw new VfsError("ENOTSUP", path, { detail: "OneDrive gives no web link for this item" });
      return link;
    });
  }

  /** 업로드 세션 주소. 구글과 달리 PUT 에 Content-Range 가 있어야 한다. */
  upload_url(path: string, size?: number): Promise<UploadTarget> {
    return this.guard(path, async () => {
      if (size !== undefined && !(Number.isSafeInteger(size) && size >= 0)) throw new VfsError("EINVAL", path, { detail: "bad size" });
      if (size === 0) throw new VfsError("EINVAL", path, { detail: "an upload URL cannot send an empty file; write it instead" });
      const place = await this.place(path);
      let endpoint: string;
      let item: object;
      let contentType = "application/octet-stream";
      if (place.found) {
        this.assertWritable(place.found, path);
        contentType = place.found.file?.mimeType ?? contentType;
        endpoint = `${itemPath(this.driveId, place.found.id)}/createUploadSession`;
        item = { [CONFLICT]: "replace" };
      } else {
        const name = newName(place.name, path);
        endpoint = `${itemPath(this.driveId, place.parent.id)}:/${encodeURIComponent(name)}:/createUploadSession`;
        item = { name, [CONFLICT]: "fail" };
      }
      const { uploadUrl } = await this.graph.json<{ uploadUrl: string }>("POST", endpoint, { item });
      const single = size !== undefined && size <= MAX_PUT;
      return {
        url: uploadUrl,
        method: "PUT",
        contentType,
        ...(single
          ? { headers: { "content-range": `bytes 0-${size - 1}/${size}` } }
          : {
              note: "send Content-Range: bytes <first>-<last>/<total>; split files over 60 MiB into chunks that are multiples of 320 KiB",
            }),
      };
    });
  }

  /** 진행 주소는 끝나면 `completed` 를 주거나 새 항목으로 넘긴다(303). */
  private async finishCopy(monitor: string, path: string): Promise<void> {
    for (let waited = 0, delay = 250; ; waited += delay, delay = Math.min(delay * 2, 5000)) {
      const res = await this.graph.external(monitor, { redirect: "manual" });
      if (res.status >= 300) return;
      const body: any = await res.json().catch(() => ({}));
      // 상태 대신 만들어진 항목을 바로 주기도 한다.
      if (body.status === "completed" || (body.status === undefined && body.id !== undefined)) return;
      if (body.status === "failed") {
        const code = String(body.error?.code ?? body.errorCode ?? "");
        const errno: Errno = code === "nameAlreadyExists" ? "EEXIST" : code === "quotaLimitReached" ? "EQUOTA" : "EIO";
        throw new VfsError(errno, path, { detail: `copy failed: ${body.error?.message ?? (code || "no reason given")}` });
      }
      if (waited >= COPY_WAIT_MS) {
        throw new VfsError("ENOTSUP", path, { detail: "the copy is still running; check the destination later" });
      }
      await this.sleep(delay);
    }
  }

  /**
   * 원드라이브와 SharePoint 의 DELETE 는 휴지통으로 보낸다. 기록을 먼저 남겨서, 기록하지 못하면
   * 지우지도 않는다. item 은 지우기 전의 이름과 자리를 담고 있어야 한다.
   */
  private async trash(item: DriveItem, batch?: string): Promise<void> {
    this.listed.clear();
    await this.log.add(this.driveId, {
      id: item.id,
      name: item.name,
      parentId: item.parentReference?.id ?? this.rootId,
      drivePath: drivePath(item),
      trashedAt: new Date().toISOString(),
      ...(item.folder ? { folder: true } : {}),
      ...(batch ? { batch } : {}),
    });
    try {
      await this.graph.send(itemPath(this.driveId, item.id), { method: "DELETE" });
    } catch (error) {
      await this.log.remove(this.driveId, item.id);
      throw error;
    }
  }

  /** 마운트 루트의 드라이브 안 경로와, 그 아래에서 지운 기록. */
  private async records() {
    const root = drivePath(await this.graph.get<DriveItem>(itemPath(this.driveId, this.rootId)));
    return { root, records: (await this.log.list(this.driveId)).filter((r) => inside(r.drivePath, root)) };
  }

  private drive() {
    return this.graph.get<{ driveType?: string; webUrl?: string; quota?: { used?: number; total?: number } }>(
      `/drives/${encodeURIComponent(this.driveId)}`,
    );
  }

  /** 없거나 볼 수 없으면 undefined. */
  private async visible(id: string): Promise<DriveItem | undefined> {
    try {
      return await this.graph.get<DriveItem>(itemPath(this.driveId, id));
    } catch (error) {
      if (error instanceof GraphError && (error.status === 404 || error.status === 403)) return undefined;
      throw error;
    }
  }

  /**
   * 검색 결과에는 경로가 없어서 부모를 거슬러 올라가 만든다. top 에 닿지 않는 것은 버린다.
   * 개인 원드라이브의 검색 결과는 드라이브 루트를 root 의 id 와 다른 id 로 가리킨다. 그래서 부모 id 만 비교하지 않고
   * 그 id 로 받은 폴더도 top 인지 보고, 그래도 부모를 찾지 못한 항목은 직접 다시 받아 부모를 확인한다.
   */
  private async locate(items: DriveItem[], top: DriveItem): Promise<{ item: DriveItem; parts: string[] }[]> {
    const topKey = idKey(top.id);
    const topIsRoot = top.parentReference?.id === undefined;
    const isTop = (folder: DriveItem) =>
      idKey(folder.id) === topKey || (topIsRoot && folder.parentReference?.id === undefined);
    const folders = new Map<string, DriveItem | undefined>([[topKey, top]]);
    const parentOf = (item: DriveItem) => {
      const id = item.parentReference?.id;
      return id === undefined ? undefined : folders.get(idKey(id));
    };
    const fetchAll = async (ids: string[]) => {
      const got: (DriveItem | undefined)[] = [];
      for (let i = 0; i < ids.length; i += PARENT_BATCH) {
        got.push(...(await Promise.all(ids.slice(i, i + PARENT_BATCH).map((id) => this.visible(id)))));
      }
      return got;
    };
    const climb = async (from: DriveItem[]) => {
      let next = from;
      while (next.length > 0) {
        const ids = new Map(next.flatMap((i) => (i.parentReference?.id ? [[idKey(i.parentReference.id), i.parentReference.id]] : [])));
        for (const key of folders.keys()) ids.delete(key);
        const got = await fetchAll([...ids.values()]);
        [...ids.keys()].forEach((key, n) => folders.set(key, got[n]));
        next = got.filter((f) => f !== undefined && !isTop(f)) as DriveItem[];
      }
    };
    await climb(items);
    const lost = items.filter((item) => !parentOf(item));
    const again = await fetchAll(lost.map((i) => i.id));
    const fresh = new Map(lost.map((item, n) => [item, again[n]]));
    await climb(again.filter((i) => i !== undefined));

    return items.flatMap((item) => {
      const parts = [item.name];
      let parent = parentOf(fresh.get(item) ?? item);
      while (parent && !isTop(parent)) {
        parts.unshift(parent.name);
        parent = parentOf(parent);
      }
      return parent ? [{ item, parts }] : [];
    });
  }

  private async add(place: Place, bytes: Uint8Array, path: string): Promise<DriveItem> {
    const name = newName(place.name, path);
    const item = `${itemPath(this.driveId, place.parent.id)}:/${encodeURIComponent(name)}:`;
    if (bytes.length > SIMPLE_UPLOAD_LIMIT) {
      return this.upload(`${item}/createUploadSession`, { name, [CONFLICT]: "fail" }, bytes);
    }
    return this.put(`${item}/content?${CONFLICT}=fail`, bytes);
  }

  private overwrite(id: string, bytes: Uint8Array): Promise<DriveItem> {
    const item = itemPath(this.driveId, id);
    if (bytes.length > SIMPLE_UPLOAD_LIMIT) {
      return this.upload(`${item}/createUploadSession`, { [CONFLICT]: "replace" }, bytes);
    }
    return this.put(`${item}/content`, bytes);
  }

  /** `PUT /content` 는 if-match 를 약속하지 않아 크기와 상관없이 업로드 세션으로 보낸다. */
  private async overwriteIfMatch(current: DriveItem, bytes: Uint8Array, ifVersion: string): Promise<DriveItem> {
    const item = itemPath(this.driveId, current.id);
    if (bytes.length > 0) {
      return this.upload(`${item}/createUploadSession`, { [CONFLICT]: "replace" }, bytes, { "if-match": ifVersion });
    }
    // 업로드 세션은 0바이트를 보낼 수 없다. 여기서는 판을 비교한 다음에 쓴다.
    if (versionOf(current) !== ifVersion) throw new GraphError(412, "preconditionFailed", "the file changed");
    return this.put(`${item}/content`, bytes, { "if-match": ifVersion });
  }

  private async put(path: string, bytes: Uint8Array, headers: Record<string, string> = {}): Promise<DriveItem> {
    const res = await this.graph.send(path, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream", ...headers },
      body: new Uint8Array(bytes),
    });
    return res.json() as Promise<DriveItem>;
  }

  private async upload(
    path: string,
    item: object,
    bytes: Uint8Array,
    headers: Record<string, string> = {},
  ): Promise<DriveItem> {
    const { uploadUrl } = await this.graph.json<{ uploadUrl: string }>("POST", path, { item }, headers);
    for (let from = 0; ; from += CHUNK) {
      const chunk = bytes.slice(from, from + CHUNK);
      const res = await this.graph.external(uploadUrl, {
        method: "PUT",
        headers: { "content-range": `bytes ${from}-${from + chunk.length - 1}/${bytes.length}` },
        body: chunk,
      });
      if (res.status !== 202) return res.json() as Promise<DriveItem>;
      if (from + chunk.length >= bytes.length) throw new GraphError(0, "incompleteUpload", "Graph did not finish the upload");
    }
  }

  /** 서비스 에러를 errno 로 바꾼다. */
  private async guard<T>(path: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof GraphError)) throw error;
      let code: Errno = "EIO";
      if (error.status === 507 || error.code === "quotaLimitReached") code = "EQUOTA";
      else if (error.status === 429 || error.status === 503) code = "ENOTSUP";
      else if (error.status === 404) code = "ENOENT";
      else if (error.status === 403 || error.status === 423) code = "EACCES";
      else if (error.status === 409 && error.code === "nameAlreadyExists") code = "EEXIST";
      throw new VfsError(code, path, { detail: error.message, cause: error });
    }
  }

  private async entry(path: string): Promise<DriveItem> {
    const parts = split(path).map(nfc);
    if (parts.length === 0) return this.graph.get<DriveItem>(itemPath(this.driveId, this.rootId));
    // 대부분은 경로 하나로 끝난다. 못 찾으면 마디마다 내려가며 원인(ENOENT, ENOTDIR)과 NFD 이름을 가린다.
    const direct = await this.graph.lookup(this.driveId, this.rootId, parts);
    if (direct) return direct;
    const { found } = await this.walk(parts, path);
    if (!found) throw new VfsError("ENOENT", path);
    return found;
  }

  private async walk(parts: string[], path: string): Promise<Place> {
    let parent: DriveItem = { id: this.rootId, name: "", folder: {} };
    for (let i = 0; ; i++) {
      const name = parts[i]!;
      const found = await this.graph.child(this.driveId, parent.id, name, path);
      if (i === parts.length - 1) return { parent, name, found };
      if (!found) throw new VfsError("ENOENT", path);
      this.assertDirectory(found, path);
      parent = found;
    }
  }

  /** 마지막 마디의 부모 폴더와, 있으면 그 항목. 루트 경로에는 쓰지 않는다. */
  private async place(path: string): Promise<Place> {
    const parts = split(path).map(nfc);
    if (parts.length === 0) throw new VfsError("EISDIR", path);
    return this.walk(parts, path);
  }

  private async file(path: string): Promise<DriveItem> {
    const item = await this.entry(path);
    if (item.folder) throw new VfsError("EISDIR", path);
    this.assertContent(item, path);
    return item;
  }

  private assertDirectory(item: DriveItem, path: string): void {
    this.assertNotShortcut(item, path);
    if (!item.folder) throw new VfsError("ENOTDIR", path);
  }

  /** 바로가기는 마운트 밖 드라이브를 가리킨다. 빈 폴더처럼 보이지 않게 거절한다. */
  private assertNotShortcut(item: DriveItem, path: string): void {
    if (item.remoteItem) {
      throw new VfsError("ENOTSUP", path, { detail: "shared folder shortcuts are not followed; mount the shared library instead" });
    }
  }

  private assertContent(item: DriveItem, path: string): void {
    this.assertNotShortcut(item, path);
    if (item.package) {
      throw new VfsError("ENOTSUP", path, { detail: `this item has no file content${item.webUrl ? `: ${item.webUrl}` : ""}` });
    }
  }

  private assertWritable(item: DriveItem, path: string): void {
    if (item.folder) throw new VfsError("EISDIR", path);
    this.assertContent(item, path);
  }

  private toStat(item: DriveItem, isRoot = false): Stat {
    const kind = item.remoteItem ? "symlink" : item.folder ? "dir" : item.package ? "native" : "file";
    const hashes = item.file?.hashes;
    const hash = hashes?.sha256Hash
      ? { algorithm: "sha256" as const, value: hashes.sha256Hash }
      : hashes?.sha1Hash
        ? { algorithm: "sha1" as const, value: hashes.sha1Hash }
        : hashes?.quickXorHash
          ? { algorithm: "quickxor" as const, value: hashes.quickXorHash }
          : undefined;
    return {
      name: isRoot ? "" : item.name,
      kind,
      size: kind === "file" ? (item.size ?? 0) : 0,
      mtime: item.fileSystemInfo?.lastModifiedDateTime ?? item.lastModifiedDateTime ?? new Date(0).toISOString(),
      ctime: item.createdDateTime ?? new Date(0).toISOString(),
      version: versionOf(item),
      ...(hash ? { hash } : {}),
      readOnly: kind === "native",
      id: item.id,
      ...(item.webUrl ? { webUrl: item.webUrl } : {}),
    };
  }
}
