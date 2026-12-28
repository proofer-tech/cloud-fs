// 마운트 코드가 함께 쓰는 것: 저장소와 제공자, 워크스페이스와 문자 해석, 갱신 토큰 사용, 로그인 링크.

import { nowSec, seal } from "../server/crypto.js";
import type { MountStore, Service } from "../store/mounts.js";
import { emailKey, PERSONAL_WORKSPACE, teamKey, type Team, type TeamStore } from "../store/teams.js";
import { VfsError } from "../vfs/errors.js";
import { nfc } from "../vfs/names.js";
import type { Providers, RootRequest, ServiceProvider, Tokens } from "./provider.js";

export interface MountDeps {
  mounts: MountStore;
  teams: TeamStore;
  providers: Providers;
  /** 콜백 주소의 앞부분(`https://cfs.example`). */
  baseUrl: () => string;
}

/** cloud-fs 에 로그인한 사용자. */
export interface User {
  sub: string;
  email: string;
}

/** 로그인 링크의 state. 봉인해서 내보내므로 고치거나 지어낼 수 없다. */
export type MountState = {
  sub: string;
  email: string;
  service: Service;
  /** 팀 키. 개인 워크스페이스면 없다. */
  team?: string;
  exp: number;
} & (
  | {
      kind: "mount";
      /** 없으면 동의를 마칠 때 빈 문자를 붙인다. */
      drive?: string;
      root: RootRequest;
      mode: "ro" | "rw";
      hidePrivate: boolean;
      isDefault: boolean;
    }
  | { kind: "connect"; drive: string }
);

export const STATE_TTL = 900;

export const callbackUrl = (deps: MountDeps, service: Service) => `${deps.baseUrl()}/mount/${service}/callback`;

export function provider(deps: MountDeps, service: Service): ServiceProvider {
  const found = Object.hasOwn(deps.providers, service) ? deps.providers[service] : undefined;
  if (!found) throw new VfsError("ENOTSUP", service, { detail: `service is not available: ${service}` });
  return found;
}

export function loginUrl(deps: MountDeps, state: DistributiveOmit<MountState, "exp">, loginHint?: string): string {
  return provider(deps, state.service).authorizeUrl({
    state: seal("mstate", { ...state, exp: nowSec() + STATE_TTL }),
    redirectUri: callbackUrl(deps, state.service),
    loginHint,
  });
}

type DistributiveOmit<T, K extends string> = T extends unknown ? Omit<T, K> : never;

/** 서비스 계정 연결이 필요하다. 메시지에 로그인 링크가 들어 있다. */
export class LoginRequired extends VfsError {
  constructor(
    path: string,
    readonly loginUrl: string,
  ) {
    super("EPERM", path, { detail: `account is not connected. Sign in and try again: ${loginUrl}` });
  }
}

/** 개인 워크스페이스면 undefined, 아니면 팀 키. */
export function teamOf(workspace: string | undefined): string | undefined {
  if (workspace === undefined || workspace.toLowerCase() === PERSONAL_WORKSPACE) return undefined;
  try {
    return teamKey(workspace);
  } catch {
    throw new VfsError("ENOENT", `cfs://${workspace}/`, { detail: "no such workspace" });
  }
}

/** 팀이 없거나 명단에 없으면 EACCES. 둘을 구별해 알려 주지 않는다. */
export async function membership(deps: MountDeps, team: string, email: string): Promise<Team> {
  const found = await deps.teams.get(team);
  if (!found || !Object.hasOwn(found.members, emailKey(email))) {
    throw new VfsError("EACCES", `cfs://${team}/`, { detail: "not a member of this team" });
  }
  return found;
}

export async function requireAdmin(deps: MountDeps, team: string, email: string): Promise<void> {
  const found = await membership(deps, team, email);
  if (found.members[emailKey(email)] !== "admin") {
    throw new VfsError("EACCES", `cfs://${team}/`, { detail: "only a team admin can change this" });
  }
}

// 가상 경로(`/dev/null`, `/mnt/g`, `cfs://`)와 객체 키로 겹치는 이름은 마운트 이름이 될 수 없다.
const RESERVED = new Set(["dev", "mnt", "cfs", "__proto__"]);

/** `g`, `G:`, `team:` 을 표에 쓰는 꼴(`G`, `team`)로 바꾼다. */
export function parseDrive(input: string): string {
  const name = nfc(input.endsWith(":") ? input.slice(0, -1) : input);
  if (/^[A-Za-z]$/.test(name)) return name.toUpperCase();
  if (/^[\p{L}\p{N}_-]{2,64}$/u.test(name) && !RESERVED.has(name.toLowerCase())) return name;
  throw new VfsError("EINVAL", input, { detail: "drive must be a letter A-Z or a name like `team:`" });
}

/**
 * 문자를 주면 그 문자(쓰고 있으면 EEXIST), 안 주면 `start` 부터 빈 문자를 차례로 고른다.
 * Z 까지 다 차면 A 부터 본다. 이름은 대소문자만 달라도 같은 것으로 본다.
 */
export function pickDrive(taken: readonly string[], requested: string | undefined, start: string): string {
  const used = new Set(taken.map((d) => d.toLowerCase()));
  if (requested !== undefined) {
    if (used.has(requested.toLowerCase())) {
      throw new VfsError("EEXIST", `${requested}:`, { detail: "drive is already in use; unmount it first" });
    }
    return requested;
  }
  const from = start.charCodeAt(0) - 65;
  for (let i = 0; i < 26; i++) {
    const letter = String.fromCharCode(65 + ((from + i) % 26));
    if (!used.has(letter.toLowerCase())) return letter;
  }
  throw new VfsError("EQUOTA", start, { detail: "no free drive letter" });
}

/** 표에 있는 드라이브만 꺼낸다(`constructor` 같은 이름이 객체 속성으로 읽히지 않게). */
export function row<T>(table: Record<string, T>, drive: string): T | undefined {
  return Object.hasOwn(table, drive) ? table[drive] : undefined;
}

/** 저장한 계정으로 access token 을 받는다. 연결이 없거나 만료됐으면 undefined. */
export async function accountTokens(deps: MountDeps, user: User, service: Service, account: string): Promise<Tokens | undefined> {
  const stored = await deps.mounts.refreshToken(user.sub, account);
  if (stored === undefined) return undefined;
  const tokens = await provider(deps, service).refresh(stored);
  if (tokens?.refreshToken && tokens.refreshToken !== stored) {
    const email = account.slice(account.indexOf(":") + 1);
    await deps.mounts.saveAccount(user.sub, service, email, tokens.refreshToken);
  }
  return tokens;
}
