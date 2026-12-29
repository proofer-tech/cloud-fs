// mount 흐름과 마운트 표 변경. 개인 표는 본인이, 팀 표는 팀 관리자만 바꾼다.

import { createHash } from "node:crypto";
import { unseal, nowSec } from "../server/crypto.js";
import type { Mount, Service } from "../store/mounts.js";
import { VfsError } from "../vfs/errors.js";
import {
  callbackUrl,
  loginUrl,
  membership,
  parseDrive,
  pickDrive,
  provider,
  requireAdmin,
  row,
  teamOf,
  type MountDeps,
  type MountState,
  type User,
} from "./context.js";
import type { Consent, RootRequest } from "./provider.js";

export interface MountRequest {
  service: Service;
  /** 생략하거나 `me` 면 개인 워크스페이스. */
  workspace?: string;
  /** `G`, `G:`, `team:`. 생략하면 서비스 기본값부터 빈 문자. */
  drive?: string;
  root?: RootRequest;
  mode?: "ro" | "rw";
  /** 기본 켬. */
  hidePrivate?: boolean;
  /** `~` 가 가리키는 기본 마운트로 정한다. */
  isDefault?: boolean;
}

export interface MountChange {
  mode?: "ro" | "rw";
  hidePrivate?: boolean;
  isDefault?: boolean;
}

export interface Completed {
  drive: string;
  team?: string;
  account: string;
  rootName: string;
}

/** state 나 확인 값의 원문 대신 저장하는 값. */
const linkId = (raw: string) => createHash("sha256").update(raw).digest("base64url");

export class MountService {
  constructor(private readonly deps: MountDeps) {}

  /** 서비스 로그인 링크를 돌려준다. 표는 동의를 마쳐야 바뀐다. */
  async request(user: User, request: MountRequest): Promise<{ loginUrl: string }> {
    const team = teamOf(request.workspace);
    const drive = request.drive === undefined ? undefined : parseDrive(request.drive);
    const { defaultDrive } = provider(this.deps, request.service);
    let taken: string[];
    if (team) {
      await requireAdmin(this.deps, team, user.email);
      taken = Object.keys((await this.deps.mounts.readTeam(team)).mounts);
    } else {
      taken = Object.keys((await this.deps.mounts.readUser(user.sub)).mounts);
    }
    pickDrive(taken, drive, defaultDrive); // 동의하기 전에 알 수 있는 실패는 여기서 알린다.
    return {
      loginUrl: loginUrl(this.deps, {
        kind: "mount",
        sub: user.sub,
        email: user.email,
        service: request.service,
        team,
        drive,
        root: { drive: request.root?.drive, folder: request.root?.folder },
        mode: request.mode ?? "rw",
        hidePrivate: request.hidePrivate ?? true,
        isDefault: request.isDefault ?? false,
      }),
    };
  }

  /** 콜백이 받은 state 를 연다. 위조, 만료, 다른 서비스의 것이면 undefined. */
  openState(service: string, state: string | undefined): MountState | undefined {
    const opened = unseal<MountState>("mstate", state);
    return opened && opened.exp >= nowSec() && opened.service === service ? opened : undefined;
  }

  /** 봉인한 값(state 나 확인 값)을 처음 쓰는 요청이면 true. 같은 값이 겹쳐 오면 하나만 처리하게 한다. */
  claim(state: MountState, raw: string, exp: number): Promise<boolean> {
    return this.deps.mounts.claimLink(state.sub, linkId(raw), exp, nowSec());
  }

  release(state: MountState, raw: string): Promise<void> {
    return this.deps.mounts.releaseLink(state.sub, linkId(raw));
  }

  claimed(state: MountState, raw: string): Promise<boolean> {
    return this.deps.mounts.linkClaimed(state.sub, linkId(raw));
  }

  exchange(state: MountState, code: string): Promise<Consent> {
    return provider(this.deps, state.service).exchange(code, callbackUrl(this.deps, state.service));
  }

  /** 동의받은 계정을 저장하고 마운트 행을 만든다. 권한은 지금 기준으로 다시 확인한다. */
  async complete(state: MountState, consent: Consent): Promise<Completed> {
    const user = { sub: state.sub, email: state.email };
    const service = provider(this.deps, state.service);
    const tokens = await service.refresh(consent.refreshToken);
    if (!tokens) throw new VfsError("EACCES", state.service, { detail: "the new sign-in was already revoked" });
    const refreshToken = tokens.refreshToken ?? consent.refreshToken;
    const save = () => this.deps.mounts.saveAccount(user.sub, state.service, consent.email, refreshToken);

    if (state.kind === "connect") {
      const table = state.team
        ? (await membership(this.deps, state.team, user.email), await this.deps.mounts.readTeam(state.team))
        : await this.deps.mounts.readUser(user.sub);
      const mount = row<Mount>(table.mounts, state.drive);
      if (!mount || mount.service !== state.service) {
        throw new VfsError("ENOENT", `${state.drive}:`, { detail: "the mount no longer exists" });
      }
      if (!(await service.canAccess(tokens.accessToken, mount.root))) {
        throw new VfsError("EACCES", `${state.drive}:`, { detail: `${consent.email} has no access to ${mount.root.name}` });
      }
      const account = await save();
      await this.deps.mounts.updateUser(user.sub, (mine) => {
        if (state.team) mine.teamAccounts[`${state.team}/${state.drive}`] = account;
        else if (mine.mounts[state.drive]) mine.mounts[state.drive]!.account = account;
      });
      return { drive: state.drive, team: state.team, account: consent.email, rootName: mount.root.name };
    }

    if (state.team) await requireAdmin(this.deps, state.team, user.email);
    const root = await service.resolveRoot(tokens.accessToken, state.root);
    const mount: Mount = { service: state.service, root, mode: state.mode, hidePrivate: state.hidePrivate };
    const account = await save();
    let drive: string;
    if (state.team) {
      drive = await this.deps.mounts.updateTeam(state.team, (table) => {
        const picked = pickDrive(Object.keys(table.mounts), state.drive, service.defaultDrive);
        table.mounts[picked] = mount;
        if (state.isDefault) table.defaultDrive = picked;
        return picked;
      });
      await this.deps.mounts.updateUser(user.sub, (mine) => {
        mine.teamAccounts[`${state.team}/${drive}`] = account;
      });
    } else {
      drive = await this.deps.mounts.updateUser(user.sub, (table) => {
        const picked = pickDrive(Object.keys(table.mounts), state.drive, service.defaultDrive);
        table.mounts[picked] = { ...mount, account };
        if (state.isDefault) table.defaultDrive = picked;
        return picked;
      });
    }
    return { drive, team: state.team, account: consent.email, rootName: root.name };
  }

  /** 마운트 행만 지운다. 드라이브의 파일과 연결한 계정은 그대로 둔다. */
  async unmount(user: User, drive: string, workspace?: string): Promise<void> {
    await this.edit(user, drive, workspace, (table, key) => {
      delete table.mounts[key];
      if (table.defaultDrive === key) delete table.defaultDrive;
    });
  }

  async configure(user: User, drive: string, change: MountChange, workspace?: string): Promise<void> {
    await this.edit(user, drive, workspace, (table, key) => {
      const mount = table.mounts[key]!;
      if (change.mode !== undefined) mount.mode = change.mode;
      if (change.hidePrivate !== undefined) mount.hidePrivate = change.hidePrivate;
      if (change.isDefault) table.defaultDrive = key;
      else if (change.isDefault === false && table.defaultDrive === key) delete table.defaultDrive;
    });
  }

  private async edit(
    user: User,
    drive: string,
    workspace: string | undefined,
    change: (table: { mounts: Record<string, Mount>; defaultDrive?: string }, key: string) => void,
  ): Promise<void> {
    const key = parseDrive(drive);
    const team = teamOf(workspace);
    const apply = (table: { mounts: Record<string, Mount>; defaultDrive?: string }) => {
      if (!Object.hasOwn(table.mounts, key)) throw new VfsError("ENOENT", `${key}:`);
      change(table, key);
    };
    if (!team) return this.deps.mounts.updateUser(user.sub, apply);
    await requireAdmin(this.deps, team, user.email);
    await this.deps.mounts.updateTeam(team, apply);
  }

}
