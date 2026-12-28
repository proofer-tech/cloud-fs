// Drive v3 REST 클라이언트. gdrive-mcp 의 src/drive.ts 를 바탕으로 했다. 모든 호출은 `send` 하나를
// 거치며 supportsAllDrives 가 붙는다. 지우기는 휴지통(trashed=true)뿐이고 영구 삭제와 권한 호출은 없다.

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";

export const FOLDER = "application/vnd.google-apps.folder";
export const SHORTCUT = "application/vnd.google-apps.shortcut";
export const NATIVE_PREFIX = "application/vnd.google-apps.";

/** 이보다 크면 resumable 업로드로 보낸다. */
export const SIMPLE_UPLOAD_LIMIT = 5 * 1024 * 1024;

const META_FIELDS =
  "id,name,mimeType,size,createdTime,modifiedTime,version,md5Checksum,parents,driveId,webViewLink,trashed,capabilities(canEdit),shortcutDetails(targetId)";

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
      res = await this.http(target.toString(), {
        ...init,
        headers: { authorization: `Bearer ${token}`, ...init.headers },
      });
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
  async children(parent: { id: string; driveId?: string }, names?: string[]): Promise<FileMeta[]> {
    const conditions = [`${quote(parent.id)} in parents`, "trashed = false"];
    if (names) conditions.push(`(${names.map((n) => `name = ${quote(n)}`).join(" or ")})`);
    const out: FileMeta[] = [];
    let pageToken: string | undefined;
    do {
      const page = await this.json<{ files?: FileMeta[]; nextPageToken?: string; incompleteSearch?: boolean }>(
        this.send(`${API}/files`, {
          q: conditions.join(" and "),
          pageSize: "1000",
          fields: `nextPageToken,incompleteSearch,files(${META_FIELDS})`,
          includeItemsFromAllDrives: "true",
          ...(parent.driveId ? { corpora: "drive", driveId: parent.driveId } : { corpora: "allDrives" }),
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

  /** 이름 바꾸기, 옮기기, 휴지통으로 보내기. */
  update(
    id: string,
    change: { name?: string; trashed?: true },
    move?: { addParents: string; removeParents: string },
  ): Promise<FileMeta> {
    return this.writeMeta("PATCH", `/files/${encodeURIComponent(id)}`, change, move);
  }

  copy(id: string, metadata: { name: string; parents: string[] }): Promise<FileMeta> {
    return this.writeMeta("POST", `/files/${encodeURIComponent(id)}/copy`, metadata);
  }

  createFile(metadata: { name: string; parents: string[]; mimeType: string }, bytes: Uint8Array): Promise<FileMeta> {
    if (bytes.length === 0) return this.createMeta(metadata);
    if (bytes.length > SIMPLE_UPLOAD_LIMIT) {
      return this.resumable("POST", `${UPLOAD}/files`, metadata, metadata.mimeType, bytes);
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

  overwrite(id: string, mimeType: string, bytes: Uint8Array): Promise<FileMeta> {
    const url = `${UPLOAD}/files/${encodeURIComponent(id)}`;
    if (bytes.length > SIMPLE_UPLOAD_LIMIT) return this.resumable("PATCH", url, {}, mimeType, bytes);
    return this.json(
      this.send(
        url,
        { uploadType: "media", fields: META_FIELDS },
        { method: "PATCH", headers: { "content-type": mimeType }, body: new Uint8Array(bytes) },
      ),
    );
  }

  private async resumable(
    method: string,
    url: string,
    metadata: object,
    mimeType: string,
    bytes: Uint8Array,
  ): Promise<FileMeta> {
    const session = await this.send(
      url,
      { uploadType: "resumable", fields: META_FIELDS },
      {
        method,
        headers: {
          "content-type": "application/json; charset=UTF-8",
          "x-upload-content-type": mimeType,
          "x-upload-content-length": String(bytes.length),
        },
        body: JSON.stringify(metadata),
      },
    );
    const location = session.headers.get("location");
    if (!location) throw new DriveError(0, "noLocation", "Drive did not return an upload URL");
    return this.json(
      this.send(location, {}, { method: "PUT", headers: { "content-type": mimeType }, body: new Uint8Array(bytes) }),
    );
  }
}
