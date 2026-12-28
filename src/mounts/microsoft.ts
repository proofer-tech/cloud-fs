// 원드라이브 제공자. `common` 엔드포인트라서 개인 계정과 회사 계정(Entra ID)을 함께 받는다.

import { GraphClient, GraphError, type DriveItem } from "../adapters/onedrive/client.js";
import type { MountRoot } from "../store/mounts.js";
import { VfsError } from "../vfs/errors.js";
import { findByName, nfc } from "../vfs/names.js";
import type { Consent, RootRequest, ServiceProvider, Tokens } from "./provider.js";

const AUTHORITY = "https://login.microsoftonline.com/common/oauth2/v2.0";
const FILES_SCOPE = "Files.ReadWrite.All";
const SCOPE = `openid profile email offline_access ${FILES_SCOPE} Sites.ReadWrite.All`;

interface Drive {
  id: string;
  name: string;
  webUrl?: string;
}

interface Site {
  id: string;
  name?: string;
  displayName?: string;
}

function client() {
  const id = process.env.MICROSOFT_CLIENT_ID?.trim();
  const secret = process.env.MICROSOFT_CLIENT_SECRET?.trim();
  if (!id || !secret) throw new VfsError("ENOTSUP", "onedrive", { detail: "Microsoft OAuth client is not configured" });
  return { id, secret };
}

/** 없거나 볼 수 없으면 undefined. 개인 계정에 SharePoint 를 물으면 400 이 온다. */
async function optional<T>(run: Promise<T>): Promise<T | undefined> {
  try {
    return await run;
  } catch (error) {
    if (error instanceof GraphError && [400, 403, 404].includes(error.status)) return undefined;
    throw error;
  }
}

const decodedPath = (url: string) => {
  try {
    return nfc(decodeURIComponent(new URL(url).pathname)).replace(/\/+$/, "").toLowerCase();
  } catch {
    return undefined;
  }
};

export class MicrosoftProvider implements ServiceProvider {
  readonly service = "onedrive";
  readonly defaultDrive = "O";

  constructor(private readonly http: typeof fetch = (input, init) => fetch(input, init)) {}

  authorizeUrl({ state, redirectUri, loginHint }: { state: string; redirectUri: string; loginHint?: string }): string {
    const url = new URL(`${AUTHORITY}/authorize`);
    url.search = new URLSearchParams({
      client_id: client().id,
      redirect_uri: redirectUri,
      response_type: "code",
      response_mode: "query",
      scope: SCOPE,
      state,
      // login_hint 가 있으면 그 계정으로 바로 간다. 없으면 어느 계정을 붙일지 고르게 한다.
      ...(loginHint ? { login_hint: loginHint } : { prompt: "select_account" }),
    }).toString();
    return url.toString();
  }

  private async token(params: Record<string, string>): Promise<{ ok: boolean; body: any }> {
    const { id, secret } = client();
    const res = await this.http(`${AUTHORITY}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...params, scope: SCOPE, client_id: id, client_secret: secret }),
    });
    const body: any = await res.json().catch(() => ({}));
    return { ok: res.ok && Boolean(body.access_token), body };
  }

  async exchange(code: string, redirectUri: string): Promise<Consent> {
    const { ok, body } = await this.token({ grant_type: "authorization_code", code, redirect_uri: redirectUri });
    if (!ok) throw new VfsError("EIO", "onedrive", { detail: `Microsoft token exchange failed: ${body.error ?? "no token"}` });
    // 범위는 `https://graph.microsoft.com/` 이 붙어 오기도 한다.
    const granted = String(body.scope ?? "").toLowerCase().split(" ");
    if (!granted.some((s) => s.split("/").pop() === FILES_SCOPE.toLowerCase())) {
      throw new VfsError("EACCES", "onedrive", { detail: "OneDrive permission was not granted" });
    }
    // ID 토큰은 토큰 엔드포인트에서 TLS 로 바로 받았으므로 서명을 확인하지 않고 읽는다(OIDC Core 3.1.3.7).
    let claims: { preferred_username?: string; email?: string } = {};
    try {
      claims = JSON.parse(Buffer.from(String(body.id_token).split(".")[1]!, "base64url").toString("utf8"));
    } catch {
      // 아래에서 거절한다.
    }
    // email 은 조직이 마음대로 넣을 수 있는 값이라 로그인 이름을 먼저 본다.
    const email = claims.preferred_username ?? claims.email;
    if (!email || !body.refresh_token) {
      throw new VfsError("EIO", "onedrive", { detail: "Microsoft returned no account name or refresh token" });
    }
    return { email, refreshToken: body.refresh_token };
  }

  async refresh(refreshToken: string): Promise<Tokens | undefined> {
    const { ok, body } = await this.token({ grant_type: "refresh_token", refresh_token: refreshToken });
    if (ok) return { accessToken: body.access_token, expiresIn: body.expires_in ?? 3600, refreshToken: body.refresh_token };
    if (body.error === "invalid_grant" || body.error === "interaction_required") return undefined;
    throw new VfsError("EIO", "onedrive", { detail: `Microsoft token refresh failed: ${body.error ?? "unknown"}` });
  }

  private graph(accessToken: string): GraphClient {
    return new GraphClient(async () => accessToken, this.http);
  }

  async resolveRoot(accessToken: string, request: RootRequest): Promise<MountRoot> {
    const graph = this.graph(accessToken);
    try {
      const { drive, name: driveName } = request.drive
        ? await this.library(graph, request.drive)
        : { drive: await graph.get<Drive>("/me/drive"), name: "OneDrive" };

      let folder = await graph.get<DriveItem>(`/drives/${encodeURIComponent(drive.id)}/root`);
      let name = driveName;
      let walked = "";
      for (const part of (request.folder ?? "").split(/[/\\]/).filter(Boolean)) {
        walked += `/${part}`;
        if (part === "." || part === "..") throw new VfsError("EINVAL", walked);
        const child = await graph.child(drive.id, folder.id, part, walked);
        if (!child) throw new VfsError("ENOENT", walked);
        if (child.remoteItem) throw new VfsError("ENOTSUP", walked, { detail: "a shared folder shortcut cannot be a mount root" });
        if (!child.folder) throw new VfsError("ENOTDIR", walked);
        folder = child;
        name = `${name}/${nfc(child.name)}`;
      }
      return { driveId: drive.id, folderId: folder.id, name };
    } catch (error) {
      if (!(error instanceof GraphError)) throw error;
      const code = error.status === 403 ? "EACCES" : error.status === 404 ? "ENOENT" : "EIO";
      throw new VfsError(code, request.drive ?? "/", { detail: error.message, cause: error });
    }
  }

  /**
   * SharePoint 문서 라이브러리를 고른다. 받는 꼴은 드라이브 id, 라이브러리 주소
   * (`https://x.sharepoint.com/sites/팀/Shared Documents`), `사이트` 또는 `사이트/라이브러리` 이름이다.
   */
  private async library(graph: GraphClient, wanted: string): Promise<{ drive: Drive; name: string }> {
    const missing = () => new VfsError("ENOENT", wanted, { detail: "no such document library for this account" });
    if (/^https:\/\//i.test(wanted)) return this.libraryByUrl(graph, wanted, missing);

    if (/^(b![^/]+|[0-9a-f]{16})$/i.test(wanted)) {
      const drive = await optional(graph.get<Drive>(`/drives/${encodeURIComponent(wanted)}`));
      if (drive) return { drive, name: nfc(drive.name) };
    }

    const [siteName = "", libraryName, ...rest] = wanted.split("/").filter(Boolean);
    if (rest.length > 0) throw new VfsError("EINVAL", wanted, { detail: "use `site/library`; put folders in the folder option" });
    const sites = (await optional(graph.list<Site>(`/sites?search=${encodeURIComponent(siteName)}`))) ?? [];
    const named = sites.flatMap((s) => [...new Set([s.displayName, s.name])].flatMap((n) => (n ? [{ name: n, id: s.id }] : [])));
    const site = findByName(named, siteName, siteName);
    if (!site) throw missing();
    const base = `/sites/${encodeURIComponent(site.id)}`;
    const drive = libraryName
      ? findByName(await graph.list<Drive>(`${base}/drives`), libraryName, wanted)
      : await graph.get<Drive>(`${base}/drive`);
    if (!drive) throw missing();
    return { drive, name: `${nfc(site.name)}/${nfc(drive.name)}` };
  }

  private async libraryByUrl(graph: GraphClient, wanted: string, missing: () => VfsError) {
    // 브라우저 주소창의 `/Forms/AllItems.aspx` 는 라이브러리의 보기 화면이다.
    const target = decodedPath(wanted)?.replace(/\/forms(\/[^/]*)?$/, "");
    if (target === undefined) throw missing();
    const url = new URL(wanted);
    const parts = url.pathname.split("/").filter(Boolean);
    // 사이트가 어디까지인지는 주소만으로 알 수 없어 긴 쪽부터 물어본다.
    for (let n = parts.length; n >= 0; n--) {
      const path = n === 0 ? "" : `:/${parts.slice(0, n).join("/")}`;
      const site = await optional(graph.get<Site>(`/sites/${url.hostname}${path}`));
      if (!site) continue;
      const drives = await graph.list<Drive>(`/sites/${encodeURIComponent(site.id)}/drives`);
      const drive = drives.find((d) => d.webUrl !== undefined && decodedPath(d.webUrl) === target);
      if (!drive) throw missing();
      return { drive, name: `${nfc(site.displayName ?? site.name ?? url.hostname)}/${nfc(drive.name)}` };
    }
    throw missing();
  }

  async canAccess(accessToken: string, root: MountRoot): Promise<boolean> {
    if (!root.driveId || !root.folderId) return false;
    const path = `/drives/${encodeURIComponent(root.driveId)}/items/${encodeURIComponent(root.folderId)}`;
    try {
      return Boolean(await optional(this.graph(accessToken).get<DriveItem>(path)));
    } catch (error) {
      if (!(error instanceof GraphError)) throw error;
      throw new VfsError("EIO", "onedrive", { detail: error.message, cause: error });
    }
  }
}
