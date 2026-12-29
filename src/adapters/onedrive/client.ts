// Microsoft Graph REST 클라이언트. 토큰을 싣는 호출은 `send` 하나를 거치고 Graph 주소로만 보낸다.
// 업로드 주소, 다운로드 주소, 복사 진행 주소는 Graph 밖이라 `external` 로 토큰 없이 부른다.
// 지우기는 DELETE(휴지통)뿐이고 영구 삭제와 권한 호출은 없다.

import { retrying } from "../retry.js";
import { findByName } from "../../vfs/names.js";

const API = "https://graph.microsoft.com/v1.0";

/** 이보다 크면 업로드 세션으로 보낸다. */
export const SIMPLE_UPLOAD_LIMIT = 10 * 1024 * 1024;

/** 업로드 세션의 조각 크기. 320KiB 의 배수여야 한다. */
export const CHUNK = 32 * 320 * 1024;

export interface DriveItem {
  id: string;
  name: string;
  size?: number;
  eTag?: string;
  cTag?: string;
  createdDateTime?: string;
  lastModifiedDateTime?: string;
  fileSystemInfo?: { lastModifiedDateTime?: string };
  webUrl?: string;
  folder?: object;
  file?: { mimeType?: string; hashes?: { quickXorHash?: string; sha1Hash?: string; sha256Hash?: string } };
  /** OneNote 전자필기장처럼 파일도 폴더도 아닌 항목. */
  package?: object;
  /** 다른 드라이브의 공유 폴더를 가리키는 바로가기. */
  remoteItem?: { webUrl?: string };
  /** 드라이브 루트에는 path 가 없다. */
  parentReference?: { driveId?: string; id?: string; path?: string };
}

export class GraphError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "GraphError";
  }
}

interface Init {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array<ArrayBuffer>;
  redirect?: "manual";
}

const isRedirect = (status: number) => status >= 300 && status < 400;

export class GraphClient {
  constructor(
    private readonly accessToken: () => Promise<string>,
    private readonly http: typeof fetch,
  ) {}

  private async request(url: string, init: Init): Promise<Response> {
    let res: Response;
    try {
      res = await retrying(() => this.http(url, init), init.method);
    } catch (error) {
      throw new GraphError(0, "network", `Graph request failed: ${(error as Error).message}`);
    }
    if (res.ok || (init.redirect === "manual" && isRedirect(res.status))) return res;
    const body: any = await res.json().catch(() => ({}));
    const code = String(body.error?.code ?? "");
    throw new GraphError(res.status, code, `Graph ${res.status}: ${body.error?.message ?? res.statusText}`);
  }

  /** path 는 API 아래의 경로이거나 Graph 가 준 다음 페이지 주소다. */
  async send(path: string, init: Init = {}): Promise<Response> {
    const url = path.startsWith("https:") ? path : `${API}${path}`;
    if (!url.startsWith(`${API}/`)) throw new GraphError(0, "badUrl", "Graph returned a link to another host");
    const token = await this.accessToken();
    return this.request(url, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } });
  }

  /** 미리 인증된 주소. 토큰을 실으면 안 된다. */
  external(url: string, init: Init = {}): Promise<Response> {
    return this.request(url, init);
  }

  async get<T>(path: string): Promise<T> {
    return (await this.send(path)).json() as Promise<T>;
  }

  async json<T>(method: string, path: string, body: object, headers: Record<string, string> = {}): Promise<T> {
    const res = await this.send(path, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    return res.json() as Promise<T>;
  }

  /** 다음 페이지까지 모두 받는다. */
  async list<T>(path: string): Promise<T[]> {
    const out: T[] = [];
    let next: string | undefined = path;
    while (next !== undefined) {
      const page: { value: T[]; "@odata.nextLink"?: string } = await this.get(next);
      out.push(...page.value);
      next = page["@odata.nextLink"];
    }
    return out;
  }

  children(driveId: string, folderId: string): Promise<DriveItem[]> {
    return this.list(`${itemPath(driveId, folderId)}/children?$top=200`);
  }

  /** 없으면 undefined. 경로는 마디마다 인코딩한다. */
  async lookup(driveId: string, folderId: string, parts: string[]): Promise<DriveItem | undefined> {
    // OneDrive 이름에 쓸 수 없는 글자는 경로 문법(`:`)을 깨뜨리므로 묻지 않는다.
    if (parts.some((p) => UNUSABLE.test(p))) return undefined;
    try {
      return await this.get<DriveItem>(`${itemPath(driveId, folderId)}:/${parts.map(encodeURIComponent).join("/")}`);
    } catch (error) {
      if (error instanceof GraphError && error.status === 404) return undefined;
      throw error;
    }
  }

  /**
   * 폴더의 자식 하나. 이름으로 바로 묻고(대소문자 무시), 없으면 목록을 받아 이름 규칙
   * (NFC, `이름~id8`)으로 고른다. 맥에서 올린 NFD 이름이 여기서 잡힌다.
   */
  async child(driveId: string, folderId: string, name: string, path: string): Promise<DriveItem | undefined> {
    return (await this.lookup(driveId, folderId, [name])) ?? findByName(await this.children(driveId, folderId), name, path);
  }
}

export const UNUSABLE = /["*:<>?/\\|]/;

export const itemPath = (driveId: string, id: string) => `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(id)}`;
