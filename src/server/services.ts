// 서버가 쓰는 저장소, 제공자, 동작 층을 한 곳에서 만든다. MCP 도구와 명령은 여기 것을 쓴다.

import { FolderCache, GoogleDriveAdapter } from "../adapters/gdrive/index.js";
import { OneDriveAdapter } from "../adapters/onedrive/index.js";
import type { MountDeps, User } from "../mounts/context.js";
import { userControl } from "../mounts/control.js";
import { GoogleProvider } from "../mounts/google.js";
import { MicrosoftProvider } from "../mounts/microsoft.js";
import { UserMountTable, type Adapters } from "../mounts/resolver.js";
import { MountService } from "../mounts/service.js";
import { TeamService } from "../mounts/teams.js";
import type { BlobStore } from "../store/blob.js";
import { MountStore } from "../store/mounts.js";
import { SessionStore } from "../store/sessions.js";
import { TeamStore } from "../store/teams.js";
import { TrashStore } from "../store/trash.js";
import { VercelBlobStore } from "../store/vercel.js";

export function createServices(blobs: BlobStore, overrides: Partial<Pick<MountDeps, "providers">> & { adapters?: Adapters } = {}) {
  const teams = new TeamStore(blobs);
  const trash = new TrashStore(blobs);
  // hidePrivate 는 마운트 표가 어댑터를 감싸 적용하므로(vfs/private.ts) 넘기지 않는다.
  // 인스턴스가 살아 있는 동안 요청 사이에 폴더 위치를 60초 기억한다.
  const folders = new FolderCache();
  const adapters: Adapters = overrides.adapters ?? {
    gdrive: ({ root, accessToken, account }) => new GoogleDriveAdapter({ root, accessToken, folders: { cache: folders, scope: account } }),
    onedrive: ({ root, accessToken }) => new OneDriveAdapter({ root, accessToken, trash }),
  };
  const deps: MountDeps = {
    mounts: new MountStore(blobs),
    teams,
    providers: overrides.providers ?? { gdrive: new GoogleProvider(), onedrive: new MicrosoftProvider() },
    baseUrl: () => {
      // 콜백 주소는 요청 헤더에서 만들지 않는다. 구글과 마이크로소프트에 등록한 주소와 같아야 한다.
      const fixed = process.env.PUBLIC_BASE_URL?.trim();
      if (!fixed) throw new Error("PUBLIC_BASE_URL must be set");
      return fixed.replace(/\/+$/, "");
    },
  };
  const mounts = new MountService(deps);
  const teamAdmin = new TeamService(teams);
  const mountTable = (user: User, workspace?: string) => new UserMountTable(deps, adapters, user, workspace);
  const sessions = new SessionStore(blobs);
  return {
    teams,
    sessions,
    mounts,
    teamAdmin,
    mountTable,
    /** exec 에 넘길 마운트와 관리 통로. 같은 표를 봐야 mount 변경이 바로 보인다. */
    session: (user: User, workspace?: string, sessionId?: string) => {
      const table = mountTable(user, workspace);
      const marks = sessionId === undefined ? undefined : sessions.workspaceMarks(user.sub, sessionId);
      return { mounts: table, control: userControl(user, table, mounts, teamAdmin, marks) };
    },
  };
}

export type Services = ReturnType<typeof createServices>;

export const services = createServices(new VercelBlobStore());
