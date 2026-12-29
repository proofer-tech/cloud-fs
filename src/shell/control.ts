// 명령이 쓰는 관리 통로: 마운트 표, 워크스페이스, 팀. 해석기는 타입만 알고, 구현은 `mounts/control.ts` 다.

import type { MountRequest, MountChange } from "../mounts/service.js";
import type { Role } from "../store/teams.js";
import type { CfsPath } from "../vfs/path.js";

export interface DriveInfo {
  drive: string;
  service: string;
  /** 마운트 루트의 표시 이름(`My Drive/프로젝트`). */
  root: string;
  mode: "ro" | "rw";
  hidePrivate: boolean;
  isDefault: boolean;
  /** 개인 마운트의 계정 이메일. 팀 마운트는 팀원마다 다르다. */
  account?: string;
}

export interface WorkspaceInfo {
  name: string;
  /** 개인 워크스페이스는 역할이 없다. */
  role?: Role;
}

/** `workspace` 는 생략하면 개인이 아니라 부르는 쪽의 현재 워크스페이스를 넘겨야 한다. */
export interface Control {
  drives(workspace: string): Promise<DriveInfo[]>;
  /** context-protocol 워크스페이스로 판정된 드라이브. 판정하지 못하면 빠질 뿐 실패하지 않는다. */
  contextWorkspaces(workspace: string): Promise<string[]>;
  home(workspace: string): Promise<CfsPath | undefined>;
  /** 서비스 로그인 링크를 돌려준다. 표는 동의를 마쳐야 바뀐다. */
  mount(request: MountRequest): Promise<{ loginUrl: string }>;
  unmount(drive: string, workspace: string): Promise<void>;
  configure(drive: string, change: MountChange, workspace: string): Promise<void>;
  /** 개인 워크스페이스(`me`)와 내가 든 팀. */
  workspaces(): Promise<WorkspaceInfo[]>;
  /** 표를 바꾼 뒤 열어 둔 어댑터를 버린다. */
  forget(): void;
  team: {
    create(name: string): Promise<void>;
    members(name: string): Promise<Array<{ email: string; role: Role }>>;
    add(name: string, email: string): Promise<void>;
    remove(name: string, email: string): Promise<void>;
    promote(name: string, email: string): Promise<void>;
  };
}
