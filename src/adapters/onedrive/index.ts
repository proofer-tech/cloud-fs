// 원드라이브, SharePoint 문서 라이브러리 어댑터. `어댑터/원드라이브.md` 구현표를 따른다.
// 마운트 하나에 인스턴스 하나이고 요청마다 새로 만든다.

import type { MountRoot } from "../../store/mounts.js";
import { VfsError, type Errno } from "../../vfs/errors.js";
import { checkNewName, copyName, nfc } from "../../vfs/names.js";
import type { OptionalOps, RequiredOps, Stat, WriteResult } from "../../vfs/ops.js";
import { CHUNK, GraphClient, GraphError, itemPath, SIMPLE_UPLOAD_LIMIT, UNUSABLE, type DriveItem } from "./client.js";

export interface OneDriveOptions {
  root: MountRoot;
  accessToken(): Promise<string>;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** 서버 쪽 복사를 기다리는 한도. */
const COPY_WAIT_MS = 50_000;

const CONFLICT = "@microsoft.graph.conflictBehavior";

const split = (path: string) => path.split("/").filter((p) => p !== "");
const join = (parts: string[]) => "/" + parts.join("/");
const fold = (name: string) => nfc(name).toLowerCase();
/** 내용이 바뀔 때만 달라지는 cTag 를 판으로 쓴다. 이름 바꾸기는 쓰기 충돌이 아니다. */
const versionOf = (item: DriveItem) => item.cTag ?? item.eTag ?? "";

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

type Implemented = "copy" | "symlink" | "readlink";

export class OneDriveAdapter implements RequiredOps, Pick<OptionalOps, Implemented> {
  private readonly graph: GraphClient;
  private readonly driveId: string;
  private readonly rootId: string;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: OneDriveOptions) {
    this.graph = new GraphClient(options.accessToken, options.fetch ?? ((input, init) => fetch(input, init)));
    const { driveId, folderId } = options.root;
    if (!driveId) throw new VfsError("EINVAL", "/", { detail: "the mount has no drive id" });
    this.driveId = driveId;
    this.rootId = folderId ?? "root";
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  stat(path: string): Promise<Stat> {
    return this.guard(path, async () => this.toStat(await this.entry(path), split(path).length === 0));
  }

  readdir(path: string): Promise<Stat[]> {
    return this.guard(path, async () => {
      const dir = await this.entry(path);
      this.assertDirectory(dir, path);
      return (await this.graph.children(this.driveId, dir.id)).map((item) => this.toStat(item));
    });
  }

  read(path: string, offset = 0, length?: number): Promise<Uint8Array> {
    return this.guard(path, async () => {
      if (offset < 0 || (length !== undefined && length < 0)) throw new VfsError("EINVAL", path);
      const item = await this.file(path);
      if (length === 0) return new Uint8Array();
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
      await this.trash(replaced.id);
    });
  }

  unlink(path: string): Promise<void> {
    return this.guard(path, async () => {
      if (split(path).length === 0) throw new VfsError("EISDIR", path);
      const { found } = await this.place(path);
      if (!found) throw new VfsError("ENOENT", path);
      if (found.folder) throw new VfsError("EISDIR", path);
      await this.trash(found.id);
    });
  }

  rmdir(path: string): Promise<void> {
    return this.guard(path, async () => {
      if (split(path).length === 0) throw new VfsError("EPERM", path);
      const { found } = await this.place(path);
      if (!found) throw new VfsError("ENOENT", path);
      if (!found.folder) throw new VfsError("ENOTDIR", path);
      if ((await this.graph.children(this.driveId, found.id)).length > 0) throw new VfsError("ENOTEMPTY", path);
      await this.trash(found.id);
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

  /** 원드라이브와 SharePoint 의 DELETE 는 휴지통으로 보낸다. */
  private async trash(id: string): Promise<void> {
    await this.graph.send(itemPath(this.driveId, id), { method: "DELETE" });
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
      mtime: item.lastModifiedDateTime ?? new Date(0).toISOString(),
      ctime: item.createdDateTime ?? new Date(0).toISOString(),
      version: versionOf(item),
      ...(hash ? { hash } : {}),
      readOnly: kind === "native",
      id: item.id,
      ...(item.webUrl ? { webUrl: item.webUrl } : {}),
    };
  }
}
