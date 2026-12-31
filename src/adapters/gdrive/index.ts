// 구글 드라이브 어댑터. `어댑터/구글드라이브.md` 구현표를 따른다. 마운트 하나에 인스턴스 하나이고
// 요청마다 새로 만든다. 경로 캐시는 인스턴스 안에 두고, 폴더만 FolderCache 로 요청 사이에 잠깐 더 기억한다.

import { extract, extractKind } from "../../extract/extract.js";
import type { MountRoot } from "../../store/mounts.js";
import { isVfsError, VfsError, type Errno } from "../../vfs/errors.js";
import { assertNameFree, checkNewName, copyName, findByName, nfc } from "../../vfs/names.js";
import type {
  OptionalOps,
  Quota,
  RequiredOps,
  SearchHit,
  ServiceOps,
  Stat,
  TextResult,
  TrashEntry,
  UploadTarget,
  WriteResult,
} from "../../vfs/ops.js";
import { DriveClient, DriveError, FOLDER, NATIVE_PREFIX, SHORTCUT, type FileMeta } from "./client.js";

export interface GoogleDriveOptions {
  root: MountRoot;
  accessToken(): Promise<string>;
  fetch?: typeof fetch;
  /**
   * 요청 사이에 폴더를 기억하는 곳과 그 안에서 이 계정이 쓰는 칸. 칸을 계정마다 나눠, 한 사람이 볼 수 있는
   * 폴더가 다른 사람의 경로 풀이에 섞이지 않게 한다. 없으면 요청 안에서만 기억한다.
   */
  folders?: { cache: FolderCache; scope: string };
}

/**
 * 부모 폴더 id 와 이름으로 찾은 하위 폴더를 ttlMs 동안 기억한다. 구글 드라이브는 경로를 마디마다 물어야 해서
 * 호출마다 같은 폴더를 다시 걷는 것이 느렸다(2026-12-31 실측, 호출 중앙값 2~4초).
 * 서버리스 인스턴스 메모리라 인스턴스끼리 나누지 않는다. 다른 인스턴스나 드라이브 앱에서 폴더를 옮기거나
 * 지우면 ttlMs 동안 옛 위치로 풀릴 수 있다. 이 인스턴스에서 바꾼 것은 바로 지운다.
 */
export class FolderCache {
  private readonly entries = new Map<string, { until: number; names: Map<string, FileMeta> }>();

  constructor(
    private readonly ttlMs = 60_000,
    private readonly maxFolders = 5_000,
    private readonly now: () => number = Date.now,
  ) {}

  get(scope: string, parentId: string, name: string): FileMeta | undefined {
    const key = keyOf(scope, parentId);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.until <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.names.get(name);
  }

  put(scope: string, parentId: string, name: string, meta: FileMeta): void {
    if (meta.mimeType !== FOLDER) return;
    const key = keyOf(scope, parentId);
    let entry = this.entries.get(key);
    if (!entry || entry.until <= this.now()) {
      if (this.entries.size >= this.maxFolders) this.entries.clear();
      entry = { until: this.now() + this.ttlMs, names: new Map() };
      this.entries.set(key, entry);
    }
    entry.names.set(name, meta);
  }

  forget(scope: string, parentId: string): void {
    this.entries.delete(keyOf(scope, parentId));
  }

  clear(scope: string): void {
    const prefix = keyOf(scope, "");
    for (const key of this.entries.keys()) if (key.startsWith(prefix)) this.entries.delete(key);
  }
}

const keyOf = (scope: string, parentId: string) => `${scope}\n${parentId}`;

/** 네이티브 문서를 읽을 때의 형식과, 쓰기를 거절하며 안내할 내보내기 형식. */
const NATIVE: Record<string, { read: string; formats: string[] }> = {
  [`${NATIVE_PREFIX}document`]: { read: "text/markdown", formats: ["md", "docx"] },
  [`${NATIVE_PREFIX}spreadsheet`]: { read: "text/csv", formats: ["csv"] },
  [`${NATIVE_PREFIX}presentation`]: { read: "text/plain", formats: ["pdf"] },
};

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** export 가 받는 형식. csv 는 첫 시트만 나온다(Drive API 의 제약). */
const EXPORTS: Record<string, Record<string, string>> = {
  [`${NATIVE_PREFIX}document`]: { md: "text/markdown", docx: DOCX, pdf: "application/pdf" },
  [`${NATIVE_PREFIX}spreadsheet`]: { csv: "text/csv", pdf: "application/pdf" },
  [`${NATIVE_PREFIX}presentation`]: { pdf: "application/pdf" },
  [`${NATIVE_PREFIX}drawing`]: { pdf: "application/pdf" },
};

const MIME_BY_EXTENSION: Record<string, string> = {
  md: "text/markdown",
  txt: "text/plain",
  csv: "text/csv",
  html: "text/html",
  json: "application/json",
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  docx: DOCX,
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const mimeFor = (name: string) =>
  MIME_BY_EXTENSION[name.slice(name.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream";

/**
 * 드라이브는 이름에 `/` 를 허용하고 `.`, `..` 라는 이름도 만들 수 있다. 그대로는 경로로 고를 수 없어
 * 모양이 비슷한 다른 문자로 바꿔 보여 주고, 그 표기로 찾는다. 드라이브의 이름은 바꾸지 않는다.
 */
function shown(name: string): string {
  if (name === ".") return "\uFF0E";
  if (name === "..") return "\uFF0E\uFF0E";
  return name.replaceAll("/", "\u2215");
}

interface Entry {
  name: string;
  id: string;
  meta: FileMeta;
}

const entries = (files: FileMeta[]): Entry[] => files.map((meta) => ({ name: shown(meta.name), id: meta.id, meta }));

/** 경로의 마지막 마디. parent 는 링크를 따라간 실제 폴더다. */
interface Place {
  parent: FileMeta;
  /** 루트부터 parent 까지의 폴더 id */
  chain: string[];
  name: string;
  found?: FileMeta;
}

const split = (path: string) => path.split("/").filter((p) => p !== "");
const join = (parts: string[]) => "/" + parts.join("/");
const isNative = (meta: FileMeta) =>
  meta.mimeType.startsWith(NATIVE_PREFIX) && meta.mimeType !== FOLDER && meta.mimeType !== SHORTCUT;

/**
 * 판 값. Drive 의 version 은 업로드 1~2초 뒤 내용이 그대로여도 다시 올라가 거짓 충돌을 만든다.
 * 내용 해시는 내용이 바뀔 때만 바뀐다. 해시가 없는 것(폴더, 네이티브 문서)은 수정 시각을 쓴다.
 */
const versionOf = (meta: FileMeta) => meta.md5Checksum || meta.modifiedTime || meta.version || "";

/** 부모를 거슬러 올라갈 때 한꺼번에 보내는 요청 수. */
const PARENT_BATCH = 20;

type Implemented = "copy" | "utimens" | "search" | "export" | "trash_list" | "restore" | "quota";

export class GoogleDriveAdapter implements RequiredOps, Pick<OptionalOps, Implemented>, ServiceOps {
  private readonly drive: DriveClient;
  private readonly root: FileMeta;
  /** 부모 id -> 이름 -> 항목. */
  private readonly cache = new Map<string, Map<string, Promise<FileMeta | undefined>>>();
  private readonly folders?: { cache: FolderCache; scope: string };

  constructor(options: GoogleDriveOptions) {
    this.drive = new DriveClient(options.accessToken, options.fetch ?? ((input, init) => fetch(input, init)));
    this.folders = options.folders;
    const { folderId, driveId } = options.root;
    this.root = { id: folderId ?? driveId ?? "root", name: "", mimeType: FOLDER, driveId };
  }

  stat(path: string): Promise<Stat> {
    return this.guard(path, async () => {
      const found = await this.entry(path);
      const meta = await this.fresh(found.id, path);
      const stat = this.toStat(meta, split(path).length === 0);
      if (stat.kind === "symlink") {
        // read, write 는 대상을 다루므로 ifVersion 에 넣을 판도 대상의 것이다. 대상이 없으면 링크의 판을 둔다.
        try {
          stat.version = versionOf(await this.follow(meta, path));
        } catch (error) {
          if (!isVfsError(error, "ENOENT")) throw error;
        }
      }
      return stat;
    });
  }

  readdir(path: string): Promise<Stat[]> {
    return this.guard(path, async () => {
      const dir = await this.directory(path);
      const children = await this.drive.children(dir);
      this.rememberFolders(dir, children);
      return children.map((meta) => this.toStat(meta));
    });
  }

  read(path: string, offset = 0, length?: number): Promise<Uint8Array> {
    return this.guard(path, async () => {
      if (offset < 0 || (length !== undefined && length < 0)) throw new VfsError("EINVAL", path);
      const meta = await this.file(path);
      const end = length === undefined ? undefined : offset + length;
      if (isNative(meta)) return (await this.exportNative(meta, path)).slice(offset, end);
      if (length === 0) return new Uint8Array();
      if (offset === 0 && end === undefined) return this.drive.download(meta.id);
      try {
        return await this.drive.download(meta.id, `bytes=${offset}-${end === undefined ? "" : end - 1}`);
      } catch (error) {
        // 끝을 지난 범위(빈 파일 포함)는 빈 결과다.
        if (error instanceof DriveError && error.status === 416) return new Uint8Array();
        throw error;
      }
    });
  }

  write(path: string, bytes: Uint8Array, ifVersion?: string): Promise<WriteResult> {
    return this.guard(path, async () => {
      const place = await this.place(path);
      if (!place.found) return { stat: this.toStat(await this.add(place, bytes, path)) };

      const target = await this.follow(place.found, path);
      if (target.mimeType === FOLDER) throw new VfsError("EISDIR", path);
      const current = await this.fresh(target.id, path);
      this.assertWritable(current, path);
      if (ifVersion === undefined || ifVersion === versionOf(current)) {
        const written = await this.drive.overwrite(current.id, current.mimeType, bytes);
        this.forget(place.parent.id, current.parents?.[0]);
        return { stat: this.toStat(written) };
      }
      // 바로가기로 들어왔어도 복사본은 사용자가 부른 경로의 폴더에 둔다. 대상의 폴더는 마운트 밖일 수 있다.
      const siblings = entries(await this.drive.children(place.parent));
      const name = copyName(shown(current.name), siblings);
      const copy = await this.drive.createFile({ name, parents: [place.parent.id], mimeType: current.mimeType }, bytes);
      this.forget(place.parent.id);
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
      const target = await this.follow(place.found, path);
      if (target.mimeType === FOLDER) throw new VfsError("EISDIR", path);
      if (bytes === undefined) return this.toStat(target);
      this.assertWritable(target, path);
      const written = await this.drive.overwrite(target.id, target.mimeType, bytes);
      this.forget(place.parent.id, target.parents?.[0]);
      return this.toStat(written);
    });
  }

  mkdir(path: string): Promise<Stat> {
    return this.guard(path, async () => {
      if (split(path).length === 0) throw new VfsError("EEXIST", path);
      const place = await this.place(path);
      if (place.found) throw new VfsError("EEXIST", path);
      const name = await this.freeName(place.parent, place.name, path);
      const made = await this.drive.createMeta({ name, parents: [place.parent.id], mimeType: FOLDER });
      this.forget(place.parent.id);
      return this.toStat(made);
    });
  }

  rename(from: string, to: string, replace = false): Promise<void> {
    return this.guard(from, async () => {
      if (split(from).length === 0) throw new VfsError("EPERM", from);
      const source = await this.place(from);
      const node = source.found;
      if (!node) throw new VfsError("ENOENT", from);
      if (split(to).length === 0) throw new VfsError("EEXIST", to);
      const target = await this.place(to);
      if (target.chain.includes(node.id)) throw new VfsError("EINVAL", to);

      const replaced = target.found?.id === node.id ? undefined : target.found;
      let name: string;
      if (replaced) {
        if (!replace) throw new VfsError("EEXIST", to);
        if (replaced.mimeType === FOLDER) {
          if (node.mimeType !== FOLDER) throw new VfsError("EISDIR", to);
          if ((await this.drive.children(replaced)).length > 0) throw new VfsError("ENOTEMPTY", to);
        } else if (node.mimeType === FOLDER) {
          throw new VfsError("ENOTDIR", to);
        }
        // 덮어쓸 때는 대상의 이름을 이어 쓴다. `이름~id8` 로 골라도 접미사가 이름에 붙지 않는다.
        name = replaced.name;
      } else {
        // 옮기기만 할 때는 저장된 이름을 둔다. 바꿔 보여 준 문자가 드라이브에 저장되지 않는다.
        name = shown(node.name) === target.name ? node.name : checkNewName(target.name, to);
        assertNameFree(entries(await this.drive.children(target.parent)), shown(name), to, node.id);
      }

      const oldParent = node.parents?.[0] ?? source.parent.id;
      const moving = source.parent.id !== target.parent.id;
      await this.drive.update(
        node.id,
        name === node.name ? {} : { name },
        moving ? { addParents: target.parent.id, removeParents: oldParent } : undefined,
      );
      // 옮긴 다음에 휴지통으로 보낸다. 옮기기가 실패하면 대상이 그대로 남는다.
      if (replaced) await this.drive.update(replaced.id, { trashed: true });
      this.forget(source.parent.id, target.parent.id, oldParent);
    });
  }

  unlink(path: string): Promise<void> {
    return this.guard(path, async () => {
      if (split(path).length === 0) throw new VfsError("EISDIR", path);
      const { parent, found } = await this.place(path);
      if (!found) throw new VfsError("ENOENT", path);
      if (found.mimeType === FOLDER) throw new VfsError("EISDIR", path);
      await this.drive.update(found.id, { trashed: true });
      this.forget(parent.id);
    });
  }

  rmdir(path: string): Promise<void> {
    return this.guard(path, async () => {
      if (split(path).length === 0) throw new VfsError("EPERM", path);
      const { parent, found } = await this.place(path);
      if (!found) throw new VfsError("ENOENT", path);
      if (found.mimeType !== FOLDER) throw new VfsError("ENOTDIR", path);
      if ((await this.drive.children(found)).length > 0) throw new VfsError("ENOTEMPTY", path);
      await this.drive.update(found.id, { trashed: true });
      this.forget(parent.id, found.id);
    });
  }

  utimens(path: string, mtime: string): Promise<void> {
    return this.guard(path, async () => {
      const time = new Date(mtime);
      if (Number.isNaN(time.getTime())) throw new VfsError("EINVAL", path);
      const target = await this.follow(await this.entry(path), path);
      const current = await this.fresh(target.id, path);
      this.assertWritable(current, path);
      await this.drive.update(current.id, { modifiedTime: time.toISOString() });
      if (current.parents?.[0]) this.forget(current.parents[0]);
    });
  }

  copy(from: string, to: string): Promise<Stat> {
    return this.guard(from, async () => {
      const source = await this.file(from);
      if (split(to).length === 0) throw new VfsError("EEXIST", to);
      const place = await this.place(to);
      if (place.found) throw new VfsError("EEXIST", to);
      const name = await this.freeName(place.parent, place.name, to);
      const copy = await this.drive.copy(source.id, { name, parents: [place.parent.id] });
      this.forget(place.parent.id);
      return this.toStat(copy);
    });
  }

  search(root: string, text: string): Promise<SearchHit[]> {
    return this.guard(root, async () => {
      if (text.trim() === "") throw new VfsError("EINVAL", root, { detail: "search text is empty" });
      // `root` 는 별칭이라 부모 id 와 견줄 실제 id 를 받는다.
      const dir = await this.fresh((await this.directory(root)).id, root);
      const located = await this.locate(await this.drive.search(text, dir.driveId ?? this.root.driveId), dir.id);
      const base = split(root).map(nfc);
      return located.map(({ meta, parts }) => ({ path: join([...base, ...parts]), stat: this.toStat(meta) }));
    });
  }

  export(path: string, format: string): Promise<Uint8Array> {
    return this.guard(path, async () => {
      const meta = await this.file(path);
      if (!isNative(meta)) throw new VfsError("EINVAL", path, { detail: "not a Google native document; copy it as is" });
      const formats = EXPORTS[meta.mimeType] ?? {};
      const key = format.toLowerCase().replace(/^\./, "");
      if (!Object.hasOwn(formats, key)) {
        const known = Object.keys(formats).join(", ");
        throw new VfsError("EINVAL", path, {
          detail: known ? `cannot export to ${format}; use one of: ${known}` : "this Google file type cannot be exported",
        });
      }
      return this.drive.export(meta.id, formats[key]!);
    });
  }

  /** 마운트 루트 아래에서 지운 것만 보인다. */
  trash_list(): Promise<TrashEntry[]> {
    return this.guard("/", async () => {
      const located = await this.locate(await this.drive.trashed(this.root.driveId), (await this.fresh(this.root.id, "/")).id);
      return located.map(({ meta, parts }) => ({
        id: meta.id,
        name: shown(meta.name),
        originalPath: join(parts),
        ...(meta.trashedTime ? { trashedAt: meta.trashedTime } : {}),
      }));
    });
  }

  restore(id: string): Promise<Stat> {
    return this.guard(id, async () => {
      const meta = await this.drive.get(id);
      const [found] = await this.locate([meta], (await this.fresh(this.root.id, "/")).id);
      if (!found || !meta.trashed) throw new VfsError("ENOENT", id, { detail: "not in the trash of this mount" });
      const path = join(found.parts);
      const parent = await this.drive.get(meta.parents![0]!);
      if (parent.trashed) throw new VfsError("ENOENT", path, { detail: "parent folder is in the trash" });
      assertNameFree(entries(await this.drive.children(parent)), shown(meta.name), path);
      const restored = await this.drive.update(id, { trashed: false });
      // 루트는 별칭(`root`)으로도 캐시에 들어 있어 전부 비운다.
      this.cache.clear();
      if (this.folders) this.folders.cache.clear(this.folders.scope);
      return this.toStat(restored);
    });
  }

  quota(): Promise<Quota> {
    return this.guard("/", async () => {
      // about 은 로그인한 사람의 용량이라 공유 드라이브의 값으로 보이면 틀린 숫자가 된다.
      if (this.root.driveId) throw new VfsError("ENOTSUP", "/", { detail: "Google does not report quota for shared drives" });
      const { usage, limit } = await this.drive.storageQuota();
      return { used: Number(usage ?? 0), ...(limit === undefined ? {} : { total: Number(limit) }) };
    });
  }

  text(path: string): Promise<TextResult> {
    return this.guard(path, async () => {
      const meta = await this.file(path);
      if (isNative(meta)) return { text: new TextDecoder().decode(await this.exportNative(meta, path)), via: "export" };
      const kind = extractKind(meta);
      if (!kind) throw new VfsError("EINVAL", path, { detail: "only PDF, docx, xlsx, pptx and hwpx text can be extracted" });
      const data = await this.drive.download(meta.id);
      try {
        return await extract(kind, data);
      } catch (error) {
        throw new VfsError("EIO", path, { detail: `cannot read this ${kind}: ${(error as Error).message}`, cause: error });
      }
    });
  }

  url(path: string): Promise<string> {
    return this.guard(path, async () => {
      const target = await this.follow(await this.entry(path), path);
      const link = target.webViewLink ?? (await this.fresh(target.id, path)).webViewLink;
      if (!link) throw new VfsError("ENOTSUP", path, { detail: "Drive gives no web link for this item" });
      return link;
    });
  }

  upload_url(path: string, size?: number): Promise<UploadTarget> {
    return this.guard(path, async () => {
      if (size !== undefined && !(Number.isSafeInteger(size) && size >= 0)) throw new VfsError("EINVAL", path, { detail: "bad size" });
      const place = await this.place(path);
      let url: string;
      let contentType: string;
      if (place.found) {
        const target = await this.follow(place.found, path);
        if (target.mimeType === FOLDER) throw new VfsError("EISDIR", path);
        this.assertWritable(target, path);
        contentType = target.mimeType;
        url = await this.drive.overwriteSession(target.id, contentType, size);
      } else {
        const name = await this.freeName(place.parent, place.name, path);
        contentType = mimeFor(name);
        url = await this.drive.createSession({ name, parents: [place.parent.id], mimeType: contentType }, size);
      }
      this.forget(place.parent.id);
      return { url, method: "PUT", contentType };
    });
  }

  /**
   * 항목마다 부모를 거슬러 올라가 rootId 부터의 경로를 만든다. Drive 검색은 폴더 아래로 좁힐 수 없어서
   * rootId 에 닿지 않는 것(마운트 밖)을 여기서 버린다.
   */
  private async locate(files: FileMeta[], rootId: string): Promise<{ meta: FileMeta; parts: string[] }[]> {
    const folders = new Map<string, FileMeta | undefined>();
    let next = files;
    while (next.length > 0) {
      const ids = [...new Set(next.flatMap((f) => f.parents?.[0] ?? []))].filter((id) => id !== rootId && !folders.has(id));
      next = [];
      for (let i = 0; i < ids.length; i += PARENT_BATCH) {
        const batch = ids.slice(i, i + PARENT_BATCH);
        const got = await Promise.all(batch.map((id) => this.visible(id)));
        batch.forEach((id, n) => folders.set(id, got[n]));
        next.push(...got.filter((f) => f !== undefined));
      }
    }
    return files.flatMap((meta) => {
      const parts: string[] = [];
      let at: FileMeta | undefined = meta;
      while (at) {
        parts.unshift(shown(at.name));
        const parent: string | undefined = at.parents?.[0];
        if (parent === rootId) return [{ meta, parts }];
        at = parent === undefined ? undefined : folders.get(parent);
      }
      return [];
    });
  }

  /** 볼 권한이 없는 상위 폴더는 마운트 밖으로 본다. 다른 실패는 그대로 던진다. */
  private async visible(id: string): Promise<FileMeta | undefined> {
    try {
      return await this.drive.get(id);
    } catch (error) {
      if (error instanceof DriveError && error.status === 404) return undefined;
      throw error;
    }
  }

  /** 서비스 에러를 errno 로 바꾼다. */
  private async guard<T>(path: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof DriveError)) throw error;
      let code: Errno = "EIO";
      if (/storageQuota|quotaExceeded|teamDriveFileLimit/i.test(error.reason)) code = "EQUOTA";
      else if (error.status === 429 || /ratelimit/i.test(error.reason)) code = "ENOTSUP";
      // 내보내기는 10MB 까지다. 권한 문제가 아니므로 403 이어도 EACCES 로 보이지 않게 한다.
      else if (error.reason === "exportSizeLimitExceeded") code = "ENOTSUP";
      else if (error.status === 404) code = "ENOENT";
      else if (error.status === 403) code = "EACCES";
      throw new VfsError(code, path, { detail: error.message, cause: error });
    }
  }

  private child(parent: FileMeta, name: string, path: string): Promise<FileMeta | undefined> {
    let names = this.cache.get(parent.id);
    if (!names) this.cache.set(parent.id, (names = new Map()));
    let found = names.get(name);
    if (!found) {
      const kept = this.folders?.cache.get(this.folders.scope, parent.id, name);
      found = kept ? Promise.resolve(kept) : this.lookupName(parent, name, path);
      names.set(name, found);
      found.then(
        (meta) => {
          if (meta && !kept && this.folders) this.folders.cache.put(this.folders.scope, parent.id, name, meta);
        },
        () => names.delete(name),
      );
    }
    return found;
  }

  /**
   * 이름으로 바로 물어보고, 정확히 맞는 것이 없으면 폴더 전체를 받아 이름 규칙(대소문자 무시,
   * `이름~id8`, 바꿔 보여 준 문자)으로 고른다.
   */
  private async lookupName(parent: FileMeta, name: string, path: string): Promise<FileMeta | undefined> {
    const forms = [...new Set([name, name.normalize("NFD")])];
    const exact = entries(await this.drive.children(parent, forms)).filter((e) => nfc(e.name) === name);
    const candidates = exact.length > 0 ? exact : entries(await this.drive.children(parent));
    return findByName(candidates, name, path)?.meta;
  }

  /** 목록에서 본 하위 폴더는 이름으로 다시 묻지 않는다. 같은 이름이 둘이면 이름 규칙에 맡긴다. */
  private rememberFolders(parent: FileMeta, children: FileMeta[]): void {
    let names = this.cache.get(parent.id);
    if (!names) this.cache.set(parent.id, (names = new Map()));
    const all = entries(children);
    const count = new Map<string, number>();
    for (const e of all) count.set(nfc(e.name), (count.get(nfc(e.name)) ?? 0) + 1);
    for (const { name, meta } of all) {
      if (meta.mimeType === FOLDER && count.get(nfc(name)) === 1) {
        names.set(nfc(name), Promise.resolve(meta));
        this.folders?.cache.put(this.folders.scope, parent.id, nfc(name), meta);
      }
    }
  }

  private forget(...parents: (string | undefined)[]): void {
    for (const id of parents) {
      if (!id) continue;
      this.cache.delete(id);
      this.folders?.cache.forget(this.folders.scope, id);
    }
  }

  /** 마지막 마디의 부모 폴더와, 있으면 그 항목. 루트 경로에는 쓰지 않는다(루트면 루트를 돌려준다). */
  private async place(path: string): Promise<Place> {
    const parts = split(path).map(nfc);
    const name = parts.pop();
    let dir = this.root;
    const chain = [dir.id];
    if (name === undefined) return { parent: dir, chain, name: "", found: dir };
    for (const part of parts) {
      const next = await this.child(dir, part, path);
      if (!next) throw new VfsError("ENOENT", path);
      dir = await this.follow(next, path);
      if (dir.mimeType !== FOLDER) throw new VfsError("ENOTDIR", path);
      chain.push(dir.id);
    }
    return { parent: dir, chain, name, found: await this.child(dir, name, path) };
  }

  /** 마지막 마디의 링크는 따라가지 않는다. */
  private async entry(path: string): Promise<FileMeta> {
    const { found } = await this.place(path);
    if (!found) throw new VfsError("ENOENT", path);
    return found;
  }

  private async follow(meta: FileMeta, path: string): Promise<FileMeta> {
    for (let depth = 0; meta.mimeType === SHORTCUT; depth++) {
      const target = meta.shortcutDetails?.targetId;
      if (!target || depth >= 8) throw new VfsError("ENOENT", path, { detail: "broken shortcut" });
      meta = await this.fresh(target, path);
    }
    return meta;
  }

  private async fresh(id: string, path: string): Promise<FileMeta> {
    const meta = await this.drive.get(id);
    if (meta.trashed) throw new VfsError("ENOENT", path);
    return meta;
  }

  private async directory(path: string): Promise<FileMeta> {
    const meta = await this.follow(await this.entry(path), path);
    if (meta.mimeType !== FOLDER) throw new VfsError("ENOTDIR", path);
    return meta;
  }

  private async file(path: string): Promise<FileMeta> {
    const meta = await this.follow(await this.entry(path), path);
    if (meta.mimeType === FOLDER) throw new VfsError("EISDIR", path);
    return meta;
  }

  /** 새 이름을 검사한다. cloud-fs 는 같은 이름을 만들지 않는다. */
  private async freeName(parent: FileMeta, name: string, path: string): Promise<string> {
    const valid = checkNewName(name, path);
    assertNameFree(entries(await this.drive.children(parent)), valid, path);
    return valid;
  }

  private async add(place: Place, bytes: Uint8Array, path: string): Promise<FileMeta> {
    const name = await this.freeName(place.parent, place.name, path);
    const made = await this.drive.createFile({ name, parents: [place.parent.id], mimeType: mimeFor(name) }, bytes);
    this.forget(place.parent.id);
    return made;
  }

  private assertWritable(meta: FileMeta, path: string): void {
    if (isNative(meta)) {
      const formats = NATIVE[meta.mimeType]?.formats;
      const guide = formats
        ? `. Export it to a new file in the same folder and edit that: ${formats
            .map((f) => `cfs export "${shown(meta.name)}" --format ${f}`)
            .join(" or ")}`
        : "";
      throw new VfsError("EROFS", path, { detail: `Google native documents are read-only${guide}` });
    }
    if (meta.capabilities?.canEdit === false) throw new VfsError("EACCES", path);
  }

  private async exportNative(meta: FileMeta, path: string): Promise<Uint8Array> {
    const type = NATIVE[meta.mimeType]?.read;
    if (!type) {
      throw new VfsError("ENOTSUP", path, {
        detail: `this Google file type cannot be read as text${meta.webViewLink ? `: ${meta.webViewLink}` : ""}`,
      });
    }
    try {
      return await this.drive.export(meta.id, type);
    } catch (error) {
      // 마크다운 내보내기를 거절하는 문서는 텍스트로 받는다(gdrive-mcp 와 같음).
      if (type === "text/markdown" && error instanceof DriveError && error.status === 400) {
        return this.drive.export(meta.id, "text/plain");
      }
      throw error;
    }
  }

  private toStat(meta: FileMeta, isRoot = false): Stat {
    const kind =
      meta.mimeType === FOLDER ? "dir" : meta.mimeType === SHORTCUT ? "symlink" : isNative(meta) ? "native" : "file";
    return {
      name: isRoot ? "" : shown(meta.name),
      kind,
      size: kind === "file" ? Number(meta.size ?? 0) : 0,
      mtime: meta.modifiedTime ?? new Date(0).toISOString(),
      ctime: meta.createdTime ?? new Date(0).toISOString(),
      version: versionOf(meta),
      ...(meta.md5Checksum ? { hash: { algorithm: "md5", value: meta.md5Checksum } } : {}),
      readOnly: kind === "native" || meta.capabilities?.canEdit === false,
      id: meta.id,
      ...(meta.webViewLink ? { webUrl: meta.webViewLink } : {}),
    };
  }
}
