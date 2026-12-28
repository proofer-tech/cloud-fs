// 구글 드라이브 제공자. 로그인과 같은 OAuth 클라이언트를 쓰되 마운트마다 드라이브 권한을 따로 받는다.

import { VfsError } from "../vfs/errors.js";
import { findByName, nfc, type Named } from "../vfs/names.js";
import type { MountRoot } from "../store/mounts.js";
import type { Consent, RootRequest, ServiceProvider, Tokens } from "./provider.js";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://www.googleapis.com/drive/v3";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";
const FOLDER = "application/vnd.google-apps.folder";

function client() {
  const id = process.env.GOOGLE_CLIENT_ID?.trim();
  const secret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  if (!id || !secret) throw new VfsError("ENOTSUP", "gdrive", { detail: "Google OAuth client is not configured" });
  return { id, secret };
}

const quote = (value: string) => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

export class GoogleProvider implements ServiceProvider {
  readonly service = "gdrive";
  readonly defaultDrive = "G";

  constructor(private readonly http: typeof fetch = (input, init) => fetch(input, init)) {}

  authorizeUrl({ state, redirectUri, loginHint }: { state: string; redirectUri: string; loginHint?: string }): string {
    const url = new URL(AUTH_URL);
    url.search = new URLSearchParams({
      client_id: client().id,
      redirect_uri: redirectUri,
      response_type: "code",
      // ro 마운트도 같은 범위를 받는다. 계정의 토큰은 하나라서 좁게 받으면 rw 마운트가 깨진다.
      scope: `openid email ${DRIVE_SCOPE}`,
      access_type: "offline",
      prompt: "consent select_account",
      state,
      ...(loginHint ? { login_hint: loginHint } : {}),
    }).toString();
    return url.toString();
  }

  private async token(params: Record<string, string>): Promise<{ ok: boolean; body: any }> {
    const { id, secret } = client();
    const res = await this.http(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...params, client_id: id, client_secret: secret }),
    });
    const body: any = await res.json().catch(() => ({}));
    return { ok: res.ok && Boolean(body.access_token), body };
  }

  async exchange(code: string, redirectUri: string): Promise<Consent> {
    const { ok, body } = await this.token({ grant_type: "authorization_code", code, redirect_uri: redirectUri });
    if (!ok) throw new VfsError("EIO", "gdrive", { detail: `Google token exchange failed: ${body.error ?? "no token"}` });
    // 동의 화면에서 드라이브 권한만 끌 수 있다.
    if (!String(body.scope ?? "").split(" ").includes(DRIVE_SCOPE)) {
      throw new VfsError("EACCES", "gdrive", { detail: "Google Drive permission was not granted" });
    }
    // ID 토큰은 토큰 엔드포인트에서 TLS 로 바로 받았으므로 서명을 확인하지 않고 읽는다(OIDC Core 3.1.3.7).
    let claims: { email?: string; email_verified?: boolean } = {};
    try {
      claims = JSON.parse(Buffer.from(String(body.id_token).split(".")[1]!, "base64url").toString("utf8"));
    } catch {
      // 아래에서 거절한다.
    }
    if (!claims.email || claims.email_verified !== true || !body.refresh_token) {
      throw new VfsError("EIO", "gdrive", { detail: "Google returned no verified account or refresh token" });
    }
    return { email: claims.email, refreshToken: body.refresh_token };
  }

  async refresh(refreshToken: string): Promise<Tokens | undefined> {
    const { ok, body } = await this.token({ grant_type: "refresh_token", refresh_token: refreshToken });
    if (ok) return { accessToken: body.access_token, expiresIn: body.expires_in ?? 3600, refreshToken: body.refresh_token };
    if (body.error === "invalid_grant") return undefined;
    throw new VfsError("EIO", "gdrive", { detail: `Google token refresh failed: ${body.error ?? "unknown"}` });
  }

  /** 볼 수 없거나 없으면 null. */
  private async api(accessToken: string, path: string, query: Record<string, string>): Promise<any> {
    const res = await this.http(`${API}${path}?${new URLSearchParams(query)}`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    const body: any = await res.json().catch(() => ({}));
    if (res.ok) return body;
    const reason = String(body.error?.errors?.[0]?.reason ?? "");
    if (res.status === 404 || (res.status === 403 && !/ratelimit|quota/i.test(reason))) return null;
    throw new VfsError("EIO", "gdrive", { detail: `Drive API ${res.status}: ${body.error?.message ?? reason}` });
  }

  private async pages<T>(accessToken: string, path: string, query: Record<string, string>, field: string): Promise<T[]> {
    const out: T[] = [];
    let pageToken: string | undefined;
    do {
      const body = await this.api(accessToken, path, { ...query, ...(pageToken ? { pageToken } : {}) });
      if (!body) throw new VfsError("EACCES", "gdrive");
      out.push(...(body[field] ?? []));
      pageToken = body.nextPageToken;
    } while (pageToken);
    return out;
  }

  async resolveRoot(accessToken: string, request: RootRequest): Promise<MountRoot> {
    let driveId: string | undefined;
    let folderId: string;
    let name: string;
    if (request.drive) {
      const drives = await this.pages<Named>(accessToken, "/drives", { pageSize: "100" }, "drives");
      const found = drives.find((d) => d.id === request.drive) ?? findByName(drives, request.drive, request.drive);
      if (!found) throw new VfsError("ENOENT", request.drive, { detail: "no such shared drive for this account" });
      driveId = folderId = found.id;
      name = nfc(found.name);
    } else {
      const root = await this.api(accessToken, "/files/root", { fields: "id" });
      if (!root) throw new VfsError("EACCES", "/");
      folderId = root.id;
      name = "My Drive";
    }

    let walked = "";
    for (const part of (request.folder ?? "").split(/[/\\]/).filter(Boolean)) {
      walked += `/${part}`;
      if (part === "." || part === "..") throw new VfsError("EINVAL", walked);
      const children = await this.pages<Named>(
        accessToken,
        "/files",
        {
          q: `${quote(folderId)} in parents and mimeType = ${quote(FOLDER)} and trashed = false`,
          fields: "nextPageToken, files(id, name)",
          pageSize: "1000",
          supportsAllDrives: "true",
          includeItemsFromAllDrives: "true",
          ...(driveId ? { corpora: "drive", driveId } : {}),
        },
        "files",
      );
      const child = findByName(children, part, walked);
      if (!child) throw new VfsError("ENOENT", walked);
      folderId = child.id;
      name = `${name}/${nfc(child.name)}`;
    }
    return { driveId, folderId, name };
  }

  async canAccess(accessToken: string, root: MountRoot): Promise<boolean> {
    const id = root.folderId ?? root.driveId ?? "root";
    const file = await this.api(accessToken, `/files/${encodeURIComponent(id)}`, {
      fields: "id, trashed",
      supportsAllDrives: "true",
    });
    return Boolean(file) && file.trashed !== true;
  }
}
