// 로그인한 사용자가 보는 마운트. 해석기의 `Mounts` 를 구현한다. 요청 하나에 인스턴스 하나를 만든다.

import type { Mounts } from "../shell/fs.js";
import type { Mount, MountRoot, Service } from "../store/mounts.js";
import { PERSONAL_WORKSPACE } from "../store/teams.js";
import { VfsError } from "../vfs/errors.js";
import type { FileSystemOps, Stat } from "../vfs/ops.js";
import { hidePrivate } from "../vfs/private.js";
import { normalizeDrive, type CfsPath } from "../vfs/path.js";
import {
  accountTokens,
  LoginRequired,
  loginUrl,
  membership,
  provider,
  row,
  teamOf,
  type MountDeps,
  type User,
} from "./context.js";
import type { Tokens } from "./provider.js";

export interface AdapterContext {
  root: MountRoot;
  hidePrivate: boolean;
  /** 부를 때마다 살아 있는 access token 을 준다. 연결이 끊겼으면 LoginRequired. */
  accessToken(): Promise<string>;
  /** 이 어댑터가 드라이브에 붙는 계정. 요청 사이 캐시를 계정마다 나누는 데 쓴다. */
  account: string;
}

/** 어댑터가 서비스마다 하나씩 넣는다. */
export type Adapters = Partial<Record<Service, (context: AdapterContext) => FileSystemOps>>;

export interface MountEntry extends Mount {
  drive: string;
  isDefault: boolean;
  /** 개인 마운트의 계정 키. 팀 마운트는 팀원마다 달라서 없다. */
  account?: string;
}

interface Opened {
  /** 거르지 않은 어댑터. 온톨로지 통로만 쓴다. */
  raw: FileSystemOps;
  ops: FileSystemOps;
}

export class UserMountTable implements Mounts {
  private readonly opened = new Map<string, Promise<Opened | undefined>>();
  private readonly tokens = new Map<string, { tokens: Tokens; until: number }>();

  constructor(
    private readonly deps: MountDeps,
    private readonly adapters: Adapters,
    private readonly user: User,
    /** 세션의 현재 워크스페이스. */
    private readonly current: string = PERSONAL_WORKSPACE,
  ) {}

  async get(drive: string, workspace?: string): Promise<FileSystemOps | undefined> {
    return (await this.opening(drive, workspace))?.ops;
  }

  /** `_context-protocol` 을 읽는 통로가 쓴다. 읽기 연산만 부른다. */
  async raw(drive: string, workspace?: string): Promise<FileSystemOps | undefined> {
    return (await this.opening(drive, workspace))?.raw;
  }

  private opening(drive: string, workspace?: string): Promise<Opened | undefined> {
    const team = teamOf(workspace ?? this.current);
    const key = `${team ?? ""}/${normalizeDrive(drive)}`;
    let ops = this.opened.get(key);
    if (!ops) {
      ops = this.open(normalizeDrive(drive), team);
      this.opened.set(key, ops);
      ops.catch(() => this.opened.delete(key));
    }
    return ops;
  }

  async list(workspace?: string): Promise<string[]> {
    return (await this.entries(workspace)).map((entry) => entry.drive);
  }

  async entries(workspace?: string): Promise<MountEntry[]> {
    const team = teamOf(workspace ?? this.current);
    const table = await this.table(team);
    return Object.keys(table.mounts)
      .sort()
      .map((drive) => ({ ...(table.mounts[drive] as Mount), drive, isDefault: table.defaultDrive === drive }));
  }

  /** 마운트 표가 바뀌면 열어 둔 어댑터를 버린다. */
  forget(): void {
    this.opened.clear();
  }

  /** `~` 가 가리키는 곳. 정하지 않았으면 undefined. */
  async home(workspace?: string): Promise<CfsPath | undefined> {
    const { defaultDrive } = await this.table(teamOf(workspace ?? this.current));
    if (defaultDrive === undefined) return undefined;
    return {
      ...(workspace === undefined ? {} : { workspace }),
      drive: defaultDrive,
      segments: [],
      trailingSlash: false,
    };
  }

  private async table(team: string | undefined) {
    if (!team) return this.deps.mounts.readUser(this.user.sub);
    await membership(this.deps, team, this.user.email);
    return this.deps.mounts.readTeam(team);
  }

  private async open(drive: string, team: string | undefined): Promise<Opened | undefined> {
    const mount = row<Mount & { account?: string }>((await this.table(team)).mounts, drive);
    if (!mount) return undefined;
    const factory = this.adapters[mount.service];
    if (!factory) throw new VfsError("ENOTSUP", `${drive}:`, { detail: `service is not available: ${mount.service}` });

    const shown = team && team !== teamOf(this.current) ? `cfs://${team}/${drive}/` : `${drive}:/`;
    const relogin = () =>
      new LoginRequired(
        shown,
        loginUrl(
          this.deps,
          { kind: "connect", sub: this.user.sub, email: this.user.email, service: mount.service, team, drive },
        ),
      );
    const account = team ? await this.teamAccount(team, drive, mount, shown, relogin) : mount.account!;

    const ops = factory({
      root: mount.root,
      hidePrivate: mount.hidePrivate,
      account: `${mount.service}:${account}`,
      accessToken: async () => {
        const tokens = await this.tokensFor(mount.service, account);
        if (!tokens) throw relogin();
        return tokens.accessToken;
      },
    });
    const limited = mount.mode === "ro" ? readOnly(ops) : ops;
    return { raw: ops, ops: mount.hidePrivate ? hidePrivate(limited, drive) : limited };
  }

  /** 끝나기 1분 전까지는 받아 둔 것을 쓴다. */
  private async tokensFor(service: Service, account: string): Promise<Tokens | undefined> {
    const cached = this.tokens.get(account);
    if (cached && cached.until > Date.now()) return cached.tokens;
    const tokens = await accountTokens(this.deps, this.user, service, account);
    if (tokens) this.tokens.set(account, { tokens, until: Date.now() + (tokens.expiresIn - 60) * 1000 });
    return tokens;
  }

  /**
   * 팀 마운트에 붙을 내 계정을 고른다. 전에 쓴 계정을 먼저 보고, 같은 서비스의 다른 계정도 본다.
   * 연결한 계정이 없으면 LoginRequired, 있어도 루트를 못 보면 EACCES 다.
   */
  private async teamAccount(
    team: string,
    drive: string,
    mount: Mount,
    shown: string,
    relogin: () => LoginRequired,
  ): Promise<string> {
    const mine = await this.deps.mounts.readUser(this.user.sub);
    const slot = `${team}/${drive}`;
    const saved = mine.teamAccounts[slot];
    const candidates = Object.keys(mine.accounts)
      .filter((key) => mine.accounts[key]!.service === mount.service)
      .sort((a, b) => Number(b === saved) - Number(a === saved));

    const service = provider(this.deps, mount.service);
    const denied: string[] = [];
    for (const account of candidates) {
      const tokens = await this.tokensFor(mount.service, account);
      if (!tokens) continue;
      if (!(await service.canAccess(tokens.accessToken, mount.root))) {
        denied.push(mine.accounts[account]!.email);
        continue;
      }
      if (account !== saved) {
        await this.deps.mounts.updateUser(this.user.sub, (table) => {
          table.teamAccounts[slot] = account;
        });
      }
      return account;
    }
    if (denied.length === 0) throw relogin();
    throw new VfsError("EACCES", shown, {
      detail: `${denied.join(", ")} has no access to ${mount.root.name}. To connect another account: ${relogin().loginUrl}`,
    });
  }
}

const WRITES = new Set(["write", "create", "mkdir", "rename", "unlink", "rmdir", "copy", "symlink", "utimens", "restore", "upload_url"]);

/** ro 마운트. 바꾸는 연산은 어댑터에 닿기 전에 EROFS 다. */
function readOnly(ops: FileSystemOps): FileSystemOps {
  const locked = (stat: Stat): Stat => ({ ...stat, readOnly: true });
  return new Proxy(ops, {
    get(target, name) {
      const value = Reflect.get(target, name);
      if (typeof value !== "function") return value;
      if (WRITES.has(name as string)) {
        return async (first: string, second?: unknown) => {
          // symlink(target, path) 는 둘째 인자가 만드는 경로다.
          throw new VfsError("EROFS", name === "symlink" ? String(second) : first);
        };
      }
      if (name === "stat") return async (path: string) => locked(await target.stat(path));
      if (name === "readdir") return async (path: string) => (await target.readdir(path)).map(locked);
      if (name === "search") {
        return async (root: string, text: string) =>
          (await target.search!(root, text)).map((hit) => ({ ...hit, stat: locked(hit.stat) }));
      }
      return value.bind(target);
    },
  });
}
