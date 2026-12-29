// Drive v3 REST 클라이언트. gdrive-mcp 의 src/drive.ts 를 바탕으로 했다. 모든 호출은 `send` 하나를
// 거치며 supportsAllDrives 가 붙는다. 지우기는 휴지통(trashed=true)뿐이고 영구 삭제와 권한 호출은 없다.

import { retrying } from "../retry.js";

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";

export const FOLDER = "application/vnd.google-apps.folder";
export const SHORTCUT = "application/vnd.google-apps.shortcut";
export const NATIVE_PREFIX = "application/vnd.google-apps.";

/** 이보다 크면 resumable 업로드로 보낸다. */
export const SIMPLE_UPLOAD_LIMIT = 5 * 1024 * 1024;

const META_FIELDS =
  "id,name,mimeType,size,createdTime,modifiedTime,version,md5Checksum,parents,driveId,webViewLink,trashed,explicitlyTrashed,trashedTime,capabilities(canEdit),shortcutDetails(targetId)";

export interface FileMeta {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  createdTime?: string;
  modifiedTime?: string;
  version?: string;
  md5Checksum?: string;
  parents?: string[];
  driveId?: string;
  webViewLink?: string;
  trashed?: boolean;
  /** 이 항목을 직접 지웠다. 지운 폴더 안에 들어 있을 뿐이면 false 다. */
  explicitlyTrashed?: boolean;
  /** 공유 드라이브의 항목에만 있다. */
  trashedTime?: string;
  capabilities?: { canEdit?: boolean };
  shortcutDetails?: { targetId?: string };
}

export class DriveError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = "DriveError";
  }
}

const quote = (value: string) => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

const wholeDrive = (driveId?: string): Record<string, string> =>
  driveId ? { corpora: "drive", driveId } : { corpora: "user" };

export class DriveClient {
  constructor(
    private readonly accessToken: () => Promise<string>,
    private readonly http: typeof fetch,
  ) {}

  private async send(
    url: string,
    query: Record<string, string> = {},
    init: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array<ArrayBuffer> } = {},
  ): Promise<Response> {
    const target = new URL(url);
    for (const [key, value] of Object.entries(query)) target.searchParams.set(key, value);
    target.searchParams.set("supportsAllDrives", "true");
    const token = await this.accessToken();
    let res: Response;
    try {
      res = await retrying(
        () => this.http(target.toString(), { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } }),
        init.method,
      );
    } catch (error) {
      throw new DriveError(0, "network", `Drive API request failed: ${(error as Error).message}`);
    }
    if (res.ok) return res;
    const body: any = await res.json().catch(() => ({}));
    const reason = String(body.error?.errors?.[0]?.reason ?? "");
    throw new DriveError(res.status, reason, `Drive API ${res.status}: ${body.error?.message ?? res.statusText}`);
  }

  private async json<T>(response: Promise<Response>): Promise<T> {
    return (await response).json() as Promise<T>;
  }

  get(id: string): Promise<FileMeta> {
    return this.json(this.send(`${API}/files/${encodeURIComponent(id)}`, { fields: META_FIELDS }));
  }

  /** 폴더의 자식. names 를 주면 그 이름들 가운데 하나인 것만 받는다. */
  children(parent: { id: string; driveId?: string }, names?: string[]): Promise<FileMeta[]> {
    const conditions = [`${quote(parent.id)} in parents`, "trashed = false"];
    if (names) conditions.push(`(${names.map((n) => `name = ${quote(n)}`).join(" or ")})`);
    return this.list(conditions, parent.driveId ? { corpora: "drive", driveId: parent.driveId } : { corpora: "allDrives" });
  }

  /** 이름이나 본문에 text 가 있는 항목. driveId 가 없으면 내 드라이브 쪽을 찾는다. */
  search(text: string, driveId?: string): Promise<FileMeta[]> {
    const names = [...new Set([text.normalize("NFC"), text.normalize("NFD")])];
    const matches = [...names.map((n) => `name contains ${quote(n)}`), `fullText contains ${quote(names[0]!)}`];
    return this.list([`(${matches.join(" or ")})`, "trashed = false"], wholeDrive(driveId));
  }

  /** 직접 지운 항목. 지운 폴더 안에 있던 것은 폴더와 함께 돌아오므로 뺀다. */
  async trashed(driveId?: string): Promise<FileMeta[]> {
    return (await this.list(["trashed = true"], wholeDrive(driveId))).filter((f) => f.explicitlyTrashed !== false);
  }

  private async list(conditions: string[], scope: Record<string, string>): Promise<FileMeta[]> {
    const out: FileMeta[] = [];
    let pageToken: string | undefined;
    do {
      const page = await this.json<{ files?: FileMeta[]; nextPageToken?: string; incompleteSearch?: boolean }>(
        this.send(`${API}/files`, {
          q: conditions.join(" and "),
          pageSize: "1000",
          fields: `nextPageToken,incompleteSearch,files(${META_FIELDS})`,
          includeItemsFromAllDrives: "true",
          ...scope,
          ...(pageToken ? { pageToken } : {}),
        }),
      );
      // 일부만 받은 목록을 전부인 것처럼 돌려주지 않는다.
      if (page.incompleteSearch) throw new DriveError(0, "incompleteSearch", "Drive returned an incomplete listing");
      out.push(...(page.files ?? []));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return out;
  }

  /** 계정의 용량. 무제한 계정은 limit 이 없다. */
  async storageQuota(): Promise<{ limit?: string; usage?: string }> {
    const about = await this.json<{ storageQuota?: { limit?: string; usage?: string } }>(
      this.send(`${API}/about`, { fields: "storageQuota(limit,usage)" }),
    );
    return about.storageQuota ?? {};
  }

  async download(id: string, range?: string): Promise<Uint8Array> {
    const res = await this.send(
      `${API}/files/${encodeURIComponent(id)}`,
      { alt: "media" },
      range ? { headers: { range } } : {},
    );
    return new Uint8Array(await res.arrayBuffer());
  }

  async export(id: string, mimeType: string): Promise<Uint8Array> {
    const res = await this.send(`${API}/files/${encodeURIComponent(id)}/export`, { mimeType });
    return new Uint8Array(await res.arrayBuffer());
  }

  private writeMeta(method: string, path: string, body: object, query: Record<string, string> = {}): Promise<FileMeta> {
    return this.json(
      this.send(
        `${API}${path}`,
        { ...query, fields: META_FIELDS },
        { method, headers: { "content-type": "application/json; charset=UTF-8" }, body: JSON.stringify(body) },
      ),
    );
  }

  /** 내용 없는 항목(폴더, 빈 파일)을 만든다. */
  createMeta(metadata: { name: string; parents: string[]; mimeType: string }): Promise<FileMeta> {
    return this.writeMeta("POST", "/files", metadata);
  }

  /** 이름 바꾸기, 옮기기, 휴지통으로 보내기와 꺼내기. */
  update(
    id: string,
    change: { name?: string; trashed?: boolean; modifiedTime?: string },
    move?: { addParents: string; removeParents: string },
  ): Promise<FileMeta> {
    return this.writeMeta("PATCH", `/files/${encodeURIComponent(id)}`, change, move);
  }

  copy(id: string, metadata: { name: string; parents: string[] }): Promise<FileMeta> {
    return this.writeMeta("POST", `/files/${encodeURIComponent(id)}/copy`, metadata);
  }

  async createFile(metadata: { name: string; parents: string[]; mimeType: string }, bytes: Uint8Array): Promise<FileMeta> {
    if (bytes.length === 0) return this.createMeta(metadata);
    if (bytes.length > SIMPLE_UPLOAD_LIMIT) {
      return this.sendTo(await this.createSession(metadata, bytes.length), metadata.mimeType, bytes);
    }
    const boundary = `cfs-${crypto.randomUUID()}`;
    const body = new Uint8Array(Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Type: ${metadata.mimeType}\r\n\r\n`),
      bytes,
      Buffer.from(`\r\n--${boundary}--`),
    ]));
    return this.json(
      this.send(
        `${UPLOAD}/files`,
        { uploadType: "multipart", fields: META_FIELDS },
        { method: "POST", headers: { "content-type": `multipart/related; boundary=${boundary}` }, body },
      ),
    );
  }

  async overwrite(id: string, mimeType: string, bytes: Uint8Array): Promise<FileMeta> {
    if (bytes.length > SIMPLE_UPLOAD_LIMIT) {
      return this.sendTo(await this.overwriteSession(id, mimeType, bytes.length), mimeType, bytes);
    }
    return this.json(
      this.send(
        `${UPLOAD}/files/${encodeURIComponent(id)}`,
        { uploadType: "media", fields: META_FIELDS },
        { method: "PATCH", headers: { "content-type": mimeType }, body: new Uint8Array(bytes) },
      ),
    );
  }

  /**
   * 새 파일의 resumable 업로드 주소. 주소를 가진 쪽은 토큰 없이 이 파일 하나의 내용을 PUT 으로 올릴 수 있고
   * 다른 것은 할 수 없다. 주소는 약 일주일 뒤 끝난다.
   */
  createSession(metadata: { name: string; parents: string[]; mimeType: string }, size?: number): Promise<string> {
    return this.session("POST", `${UPLOAD}/files`, metadata, metadata.mimeType, size);
  }

  /** 있는 파일의 내용을 바꾸는 resumable 업로드 주소. */
  overwriteSession(id: string, mimeType: string, size?: number): Promise<string> {
    return this.session("PATCH", `${UPLOAD}/files/${encodeURIComponent(id)}`, {}, mimeType, size);
  }

  private async session(method: string, url: string, metadata: object, mimeType: string, size?: number): Promise<string> {
    const res = await this.send(
      url,
      { uploadType: "resumable", fields: META_FIELDS },
      {
        method,
        headers: {
          "content-type": "application/json; charset=UTF-8",
          "x-upload-content-type": mimeType,
          ...(size === undefined ? {} : { "x-upload-content-length": String(size) }),
        },
        body: JSON.stringify(metadata),
      },
    );
    const location = res.headers.get("location");
    if (!location) throw new DriveError(0, "noLocation", "Drive did not return an upload URL");
    return location;
  }

  private sendTo(session: string, mimeType: string, bytes: Uint8Array): Promise<FileMeta> {
    return this.json(
      this.send(session, {}, { method: "PUT", headers: { "content-type": mimeType }, body: new Uint8Array(bytes) }),
    );
  }
}
