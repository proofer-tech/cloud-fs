// 마운트 표. 개인 표(users/<sub>/mounts.json)에는 마운트와 연결한 계정(봉인한 갱신 토큰)이 있고,
// 팀 표(teams/<팀>/mounts.json)에는 마운트만 있다. 팀원은 자기 개인 표의 계정으로 팀 마운트에 붙는다.

import { seal, unseal } from "../server/crypto.js";
import { normalizeDrive } from "../vfs/path.js";
import { readJson, segment, updateJson, type BlobStore } from "./blob.js";
import { teamKey } from "./teams.js";

export type Service = "gdrive" | "onedrive";

/** 저장 단위 하나(내 드라이브, 공유 드라이브 등) 또는 그 안의 폴더. */
export interface MountRoot {
  driveId?: string;
  folderId?: string;
  name: string;
}

export interface Mount {
  service: Service;
  root: MountRoot;
  mode: "ro" | "rw";
  hidePrivate: boolean;
}

export interface UserMount extends Mount {
  /** accounts 의 키. */
  account: string;
}

export interface Account {
  service: Service;
  email: string;
  /** seal 로 봉인한 값. 평문 갱신 토큰은 저장하지 않는다. */
  refreshToken: string;
}

export interface UserMounts {
  mounts: Record<string, UserMount>;
  accounts: Record<string, Account>;
  /** `<팀 키>/<문자>` -> 그 팀 마운트에 쓸 내 계정. */
  teamAccounts: Record<string, string>;
  defaultDrive?: string;
}

export interface TeamMounts {
  mounts: Record<string, Mount>;
  defaultDrive?: string;
}

export const accountKey = (service: Service, email: string) => `${service}:${email.toLowerCase()}`;

const userPath = (sub: string) => `users/${segment(sub)}/mounts.json`;
const linksPath = (sub: string) => `users/${segment(sub)}/links.json`;
const teamPath = (team: string) => `teams/${segment(teamKey(team))}/mounts.json`;

const emptyUser = (): UserMounts => ({ mounts: {}, accounts: {}, teamAccounts: {} });

/** 팀 표에는 정해진 필드만 옮겨 적는다. 토큰이나 계정이 딸려 들어오지 않게 한다. */
function shared({ service, root, mode, hidePrivate }: Mount): Mount {
  const { driveId, folderId, name } = root;
  return { service, root: { driveId, folderId, name }, mode, hidePrivate };
}

export class MountStore {
  constructor(private readonly blobs: BlobStore) {}

  async readUser(sub: string): Promise<UserMounts> {
    return (await readJson<UserMounts>(this.blobs, userPath(sub))) ?? emptyUser();
  }

  /** change 는 충돌하면 다시 불리므로 받은 표만 고쳐야 한다. */
  async updateUser<R>(sub: string, change: (table: UserMounts) => R): Promise<R> {
    return updateJson<UserMounts, R>(this.blobs, userPath(sub), (current) => {
      const value = current ?? emptyUser();
      const result = change(value);
      return { value, result };
    });
  }

  /** 계정을 연결하거나 갱신 토큰을 바꾼다(원드라이브는 갱신 때마다 새 토큰을 줄 수 있다). */
  async saveAccount(sub: string, service: Service, email: string, refreshToken: string): Promise<string> {
    const key = accountKey(service, email);
    const sealed = seal("drive", { t: refreshToken, sub, key });
    await this.updateUser(sub, (table) => {
      table.accounts[key] = { service, email, refreshToken: sealed };
    });
    return key;
  }

  /** 연결한 적이 없으면 undefined. 봉인을 풀 수 없으면 던진다. */
  async refreshToken(sub: string, key: string): Promise<string | undefined> {
    const account = (await this.readUser(sub)).accounts[key];
    if (!account) return undefined;
    const opened = unseal<{ t: string; sub: string; key: string }>("drive", account.refreshToken);
    // 다른 사용자나 다른 계정의 봉인 값을 옮겨 붙인 것은 받지 않는다.
    if (!opened || opened.sub !== sub || opened.key !== key) throw new Error(`cannot open stored token for ${key}`);
    return opened.t;
  }

  /**
   * 로그인 링크 하나를 처음 쓰는 요청만 true 를 받는다. 동시에 와도 하나만 true 다.
   * 만료된 링크는 콜백이 먼저 거절하므로 기록에서 지운다.
   */
  async claimLink(sub: string, link: string, exp: number, now: number): Promise<boolean> {
    return updateJson<Record<string, number>, boolean>(this.blobs, linksPath(sub), (current) => {
      if (current && Object.hasOwn(current, link)) return { result: false };
      const live = Object.entries(current ?? {}).filter(([, until]) => until >= now);
      return { value: Object.fromEntries([...live, [link, exp]]), result: true };
    });
  }

  /** 처리에 실패한 링크는 만료 전까지 다시 쓸 수 있게 되돌린다. */
  async releaseLink(sub: string, link: string): Promise<void> {
    await updateJson<Record<string, number>, void>(this.blobs, linksPath(sub), (current) => {
      if (!current || !Object.hasOwn(current, link)) return { result: undefined };
      const { [link]: _, ...rest } = current;
      return { value: rest, result: undefined };
    });
  }

  async linkClaimed(sub: string, link: string): Promise<boolean> {
    return Object.hasOwn((await readJson<Record<string, number>>(this.blobs, linksPath(sub))) ?? {}, link);
  }

  async readTeam(team: string): Promise<TeamMounts> {
    return (await readJson<TeamMounts>(this.blobs, teamPath(team))) ?? { mounts: {} };
  }

  /** 관리자 확인은 부르는 쪽이 한다. */
  async updateTeam<R>(team: string, change: (table: TeamMounts) => R): Promise<R> {
    return updateJson<TeamMounts, R>(this.blobs, teamPath(team), (current) => {
      const table = current ?? { mounts: {} };
      const result = change(table);
      const mounts = Object.fromEntries(
        Object.entries(table.mounts).map(([drive, mount]) => [normalizeDrive(drive), shared(mount)]),
      );
      return { value: { mounts, defaultDrive: table.defaultDrive }, result };
    });
  }
}
