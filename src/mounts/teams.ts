// 팀 생성과 명단 관리의 동작 층. 누가 무엇을 할 수 있는지는 여기서 정한다.
// 명단을 바꾸는 확인은 TeamStore.update 의 change 안에서 해서, 충돌 뒤 최신 명단으로 다시 확인된다.

import { emailKey, teamKey, type Role, type Team, type TeamStore } from "../store/teams.js";
import { VfsError } from "../vfs/errors.js";
import type { User } from "./context.js";

const shown = (team: string) => `cfs://${team}/`;

function key(team: string): string {
  try {
    return teamKey(team);
  } catch {
    throw new VfsError("EINVAL", team, { detail: "team names are 2-64 letters, digits, `_` or `-`, and not `me`" });
  }
}

function address(email: string): string {
  const e = emailKey(email);
  if (!/^[^\s@<>,]+@[^\s@<>,]+\.[^\s@<>,]+$/.test(e)) throw new VfsError("EINVAL", email, { detail: "not an email address" });
  return e;
}

export class TeamService {
  constructor(private readonly teams: TeamStore) {}

  async create(actor: User, name: string): Promise<void> {
    const team = key(name);
    if (!(await this.teams.create(name, actor.email))) throw new VfsError("EEXIST", shown(team));
  }

  /** 팀 이름을 주지 않으면 내가 든 팀들이다. */
  async list(actor: User): Promise<Array<{ name: string; role: Role }>> {
    const teams = await this.teams.teamsFor(actor.email);
    return teams
      .map((team) => ({ name: team.name, role: team.members[emailKey(actor.email)]! }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** 명단은 팀원만 본다. */
  async members(actor: User, name: string): Promise<Array<{ email: string; role: Role }>> {
    const team = key(name);
    const found = await this.teams.get(team);
    if (!found || !Object.hasOwn(found.members, emailKey(actor.email))) {
      throw new VfsError("EACCES", shown(team), { detail: "not a member of this team" });
    }
    return Object.entries(found.members)
      .map(([email, role]) => ({ email, role }))
      .sort((a, b) => a.email.localeCompare(b.email));
  }

  /** 새 팀원은 일반 팀원이다. 이미 있으면 역할을 건드리지 않고 EEXIST. */
  async add(actor: User, name: string, email: string): Promise<void> {
    const member = address(email);
    await this.change(actor, name, (team) => {
      if (Object.hasOwn(team.members, member)) throw new VfsError("EEXIST", member);
      team.members[member] = "member";
    });
  }

  async remove(actor: User, name: string, email: string): Promise<void> {
    const member = address(email);
    await this.change(actor, name, (team) => {
      if (!Object.hasOwn(team.members, member)) throw new VfsError("ENOENT", member);
      delete team.members[member];
      if (!Object.values(team.members).includes("admin")) {
        throw new VfsError("EPERM", member, { detail: "a team needs at least one admin" });
      }
    });
  }

  async promote(actor: User, name: string, email: string): Promise<void> {
    const member = address(email);
    await this.change(actor, name, (team) => {
      if (!Object.hasOwn(team.members, member)) throw new VfsError("ENOENT", member);
      team.members[member] = "admin";
    });
  }

  private async change(actor: User, name: string, apply: (team: Team) => void): Promise<void> {
    const team = key(name);
    const denied = () => new VfsError("EACCES", shown(team), { detail: "only a team admin can change this" });
    // 없는 팀과 남의 팀을 구별해 알려 주지 않는다. 팀은 지우지 않으므로 이 확인은 낡지 않는다.
    if (!(await this.teams.get(team))) throw denied();
    await this.teams.update(team, (current) => {
      if (current.members[emailKey(actor.email)] !== "admin") throw denied();
      apply(current);
    });
  }
}
