// 팀과 명단. 로그인 때 "이 이메일이 어느 팀에든 있는가"를 한 번의 읽기로 답하도록
// 모든 팀의 명단을 블롭 하나(teams/roster.json)에 둔다.

import { nfc } from "../vfs/names.js";
import { readJson, updateJson, type BlobStore } from "./blob.js";

export type Role = "admin" | "member";

export interface Team {
  name: string;
  /** 소문자 이메일 -> 역할. */
  members: Record<string, Role>;
}

interface Roster {
  teams: Record<string, Team>;
}

/** 개인 워크스페이스 이름. 팀 이름으로 쓸 수 없다. */
export const PERSONAL_WORKSPACE = "me";

const ROSTER = "teams/roster.json";

/** 한 글자는 드라이브 문자로 읽히므로 두 글자 이상이다. 대소문자만 다른 이름은 같은 팀이다. */
export function teamKey(name: string): string {
  const key = nfc(name).toLowerCase();
  if (!/^[\p{L}\p{N}_-]{2,64}$/u.test(key) || key === PERSONAL_WORKSPACE) {
    throw new Error(`invalid team name: ${JSON.stringify(name)}`);
  }
  return key;
}

export const emailKey = (email: string) => email.trim().toLowerCase();

export class TeamStore {
  constructor(private readonly blobs: BlobStore) {}

  private async roster(): Promise<Roster> {
    return (await readJson<Roster>(this.blobs, ROSTER)) ?? { teams: {} };
  }

  async get(name: string): Promise<Team | undefined> {
    const { teams } = await this.roster();
    const key = teamKey(name);
    return Object.hasOwn(teams, key) ? teams[key] : undefined;
  }

  async teamsFor(email: string): Promise<Team[]> {
    const e = emailKey(email);
    return Object.values((await this.roster()).teams).filter((team) => Object.hasOwn(team.members, e));
  }

  async isMember(email: string): Promise<boolean> {
    return (await this.teamsFor(email)).length > 0;
  }

  /** 만든 사람이 첫 관리자다. 같은 이름의 팀이 있으면 false. */
  async create(name: string, creator: string): Promise<boolean> {
    const key = teamKey(name);
    return updateJson<Roster, boolean>(this.blobs, ROSTER, (current) => {
      const roster = current ?? { teams: {} };
      if (Object.hasOwn(roster.teams, key)) return { result: false };
      roster.teams[key] = { name: nfc(name), members: { [emailKey(creator)]: "admin" } };
      return { value: roster, result: true };
    });
  }

  /**
   * 명단을 바꾼다. 팀이 없거나 관리자가 하나도 남지 않으면 던지고 아무것도 쓰지 않는다.
   * 누가 바꿀 수 있는지는 부르는 쪽이 change 안에서 확인한다(충돌 뒤 최신 명단으로 다시 확인된다).
   */
  async update<R>(name: string, change: (team: Team) => R): Promise<R> {
    const key = teamKey(name);
    return updateJson<Roster, R>(this.blobs, ROSTER, (current) => {
      if (!current || !Object.hasOwn(current.teams, key)) throw new Error(`no such team: ${name}`);
      const team = current.teams[key]!;
      const result = change(team);
      team.members = Object.fromEntries(Object.entries(team.members).map(([email, role]) => [emailKey(email), role]));
      if (!Object.values(team.members).includes("admin")) throw new Error(`team ${name} needs at least one admin`);
      return { value: current, result };
    });
  }
}
