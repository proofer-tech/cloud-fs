// 로그인한 사용자 한 명의 관리 통로. 마운트 표, 마운트 흐름, 팀 관리를 명령이 쓰는 꼴로 묶는다.

import type { Control } from "../shell/control.js";
import { PERSONAL_WORKSPACE } from "../store/teams.js";
import type { User } from "./context.js";
import type { UserMountTable } from "./resolver.js";
import type { MountService } from "./service.js";
import type { TeamService } from "./teams.js";
import { contextWorkspaces, type WorkspaceMarks } from "./workspaces.js";

export function userControl(
  user: User,
  table: UserMountTable,
  mounts: MountService,
  teams: TeamService,
  marks?: WorkspaceMarks,
): Control {
  return {
    drives: async (workspace) =>
      (await table.entries(workspace)).map((entry) => ({
        drive: entry.drive,
        service: entry.service,
        root: entry.root.name,
        mode: entry.mode,
        hidePrivate: entry.hidePrivate,
        isDefault: entry.isDefault,
        account: entry.account?.slice(entry.account.indexOf(":") + 1),
      })),
    contextWorkspaces: (workspace) => contextWorkspaces(table, workspace, marks),
    home: (workspace) => table.home(workspace).then((home) => home && { ...home, workspace: undefined }),
    mount: (request) => mounts.request(user, request),
    unmount: (drive, workspace) => mounts.unmount(user, drive, workspace),
    configure: (drive, change, workspace) => mounts.configure(user, drive, change, workspace),
    workspaces: async () => [{ name: PERSONAL_WORKSPACE }, ...(await teams.list(user))],
    forget: () => table.forget(),
    team: {
      create: (name) => teams.create(user, name),
      members: (name) => teams.members(user, name),
      add: (name, email) => teams.add(user, name, email),
      remove: (name, email) => teams.remove(user, name, email),
      promote: (name, email) => teams.promote(user, name, email),
    },
  };
}
