// 명령 구현이 쓰는 파일 연산. CfsPath 를 마운트와 마운트 안 경로로 나누고, 같은 exec 안에서
// 읽은 판을 기억해 쓰기의 ifVersion 으로 넘긴다. exec 하나에 ShellFs 하나를 만든다.

import { isVfsError, VfsError } from "../vfs/errors.js";
import type { FileSystemOps, Stat, WriteResult } from "../vfs/ops.js";
import { formatPath, mountPath, normalizeDrive, type CfsPath } from "../vfs/path.js";
import { inOntology, isOntologyName, ONTOLOGY } from "../vfs/private.js";

export interface Mounts {
  /** 그 문자에 마운트가 없으면 undefined. 계정 미연결이나 권한 없음은 VfsError 로 던진다. */
  get(drive: string, workspace?: string): Promise<FileSystemOps | undefined>;
  list(workspace?: string): Promise<string[]>;
  /** hide_private 를 거르지 않은 드라이브. 없으면 get 과 같다. */
  raw?(drive: string, workspace?: string): Promise<FileSystemOps | undefined>;
}

/** 워크스페이스 하나의 고정된 마운트 표. */
export function staticMounts(table: Record<string, FileSystemOps>): Mounts {
  const map = new Map(Object.entries(table).map(([drive, ops]) => [normalizeDrive(drive), ops]));
  return {
    get: async (drive, workspace) => (workspace === undefined ? map.get(drive) : undefined),
    list: async (workspace) => (workspace === undefined ? [...map.keys()].sort() : []),
  };
}

export interface Conflict {
  path: string;
  copyPath: string;
}

const EPOCH = new Date(0).toISOString();

/** `/dev/null` 은 마운트가 아니라 해석기가 직접 다룬다. */
export function isNullDevice(path: CfsPath): boolean {
  return path.drive === "dev" && path.segments.length === 1 && path.segments[0] === "null";
}

export interface OntologyEntry {
  path: CfsPath;
  stat: Stat;
  /** 폴더일 때. */
  entries?: Stat[];
  /** 파일일 때. */
  data?: Uint8Array;
}

/** exec 의 시간 한도를 넘었다. 더는 드라이브를 부르지 않는다. */
export class TimeLimit extends Error {
  constructor() {
    super("time limit reached");
    this.name = "TimeLimit";
  }
}

export class ShellFs {
  /** 이번 exec 에서 난 쓰기 충돌. */
  readonly conflicts: Conflict[] = [];
  private readonly byPath = new Map<string, string>();
  private readonly byId = new Map<string, string>();
  /** `cfs ws use` 로 바꾼 워크스페이스. exec 를 시작한 워크스페이스 그대로면 undefined. */
  switched?: string;
  /** 한도를 넘어 거절한 연산이 있다. */
  expired = false;
  /** 이미 모은 출력을 쓰는 동안은 한도를 보지 않는다. */
  finishing = false;

  constructor(
    private readonly mounts: Mounts,
    private readonly workspace?: string,
    /** 이 시각(ms)이 지나면 새 연산을 시작하지 않는다. */
    private readonly deadline = Infinity,
  ) {}

  async stat(path: CfsPath): Promise<Stat> {
    if (path.drive === null) return virtualDir("");
    if (isNullDevice(path)) return { ...virtualDir("null"), kind: "file" };
    const stat = await this.at(path, (ops, inner) => ops.stat(inner));
    if (path.trailingSlash && stat.kind !== "dir" && stat.kind !== "symlink") {
      throw new VfsError("ENOTDIR", formatPath(path));
    }
    return stat;
  }

  async readdir(path: CfsPath): Promise<Stat[]> {
    if (path.drive === null) {
      // `ls /` 는 `g h o s` 처럼 소문자로 보인다.
      const drives = await this.mounts.list(path.workspace ?? this.switched);
      return drives.map((d) => virtualDir(d.length === 1 ? d.toLowerCase() : d));
    }
    return this.at(path, (ops, inner) => ops.readdir(inner));
  }

  async read(path: CfsPath, offset?: number, length?: number): Promise<Uint8Array> {
    if (isNullDevice(path)) return new Uint8Array();
    this.assertInDrive(path, "EISDIR");
    return this.at(path, async (ops, inner) => {
      // 판을 먼저 본다. 그 사이에 바뀌면 충돌로 판정되는 쪽이라 원본이 덮이지 않는다.
      const stat = await follow(ops, inner);
      const data = await ops.read(inner, offset, length);
      this.remember(path, stat);
      return data;
    });
  }

  /** ifVersion 을 주지 않으면 이번 exec 에서 읽은 판을 쓴다. 읽은 적이 없으면 조건 없이 쓴다. */
  async write(path: CfsPath, bytes: Uint8Array, ifVersion?: string): Promise<WriteResult> {
    if (isNullDevice(path)) return { stat: await this.stat(path) };
    this.assertInDrive(path, "EISDIR");
    return this.at(path, async (ops, inner) => {
      const known = ifVersion ?? (await this.recall(path, ops, inner));
      const result = await ops.write(inner, bytes, known);
      if (!result.conflict) {
        this.remember(path, result.stat);
        return result;
      }
      const conflict = {
        path: formatPath(inside(path, result.conflict.path)),
        copyPath: formatPath(inside(path, result.conflict.copyPath)),
      };
      this.conflicts.push(conflict);
      this.remember(inside(path, result.conflict.copyPath), result.stat);
      return { stat: result.stat, conflict };
    });
  }

  /** 지금 내용을 읽어 뒤에 붙인다. 파일이 없으면 만든다. */
  async append(path: CfsPath, bytes: Uint8Array): Promise<WriteResult> {
    let old: Uint8Array = new Uint8Array();
    try {
      old = await this.read(path);
    } catch (error) {
      if (!isVfsError(error, "ENOENT")) throw error;
    }
    const joined = new Uint8Array(old.length + bytes.length);
    joined.set(old);
    joined.set(bytes, old.length);
    return this.write(path, joined);
  }

  async create(path: CfsPath, bytes: Uint8Array | undefined, exclusive: boolean): Promise<Stat> {
    this.assertInDrive(path, "EEXIST");
    return this.at(path, (ops, inner) => ops.create(inner, bytes, exclusive));
  }

  async mkdir(path: CfsPath): Promise<Stat> {
    this.assertInDrive(path, "EEXIST");
    return this.at(path, (ops, inner) => ops.mkdir(inner));
  }

  /** 마운트가 다르면 EXDEV. 복사 후 삭제는 명령이 한다. */
  async rename(from: CfsPath, to: CfsPath, replace?: boolean): Promise<void> {
    this.assertInDrive(from, "EPERM");
    this.assertInDrive(to, "EPERM");
    if (this.mountKey(from) !== this.mountKey(to)) throw new VfsError("EXDEV", formatPath(to));
    await this.at(from, async (ops, inner) => {
      const current = await this.current(from, ops, inner);
      await ops.rename(inner, mountPath(to), replace);
      this.byPath.delete(this.pathKey(from));
      this.byPath.delete(this.pathKey(to));
      if (current) this.remember(to, await follow(ops, mountPath(to)));
    });
  }

  /** 같은 마운트 안의 서버 쪽 복사. 마운트가 다르거나 어댑터에 copy 가 없으면 false 다. */
  async copy(from: CfsPath, to: CfsPath): Promise<boolean> {
    this.assertInDrive(from, "EPERM");
    this.assertInDrive(to, "EPERM");
    if (this.mountKey(from) !== this.mountKey(to)) return false;
    return this.at(from, async (ops, inner) => {
      if (!ops.copy) return false;
      await ops.copy(inner, mountPath(to));
      return true;
    });
  }

  /** 수정 시각을 바꾼다. 우리가 바꾼 판은 다음 쓰기에서 충돌로 보지 않는다. */
  async utimens(path: CfsPath, mtime: string): Promise<void> {
    if (isNullDevice(path)) return;
    this.assertInDrive(path, "EPERM");
    await this.at(path, async (ops, inner) => {
      if (!ops.utimens) throw new VfsError("ENOTSUP", inner, { detail: "this drive cannot set modification times" });
      const current = await this.current(path, ops, inner);
      await ops.utimens(inner, mtime);
      if (current) this.remember(path, await follow(ops, inner));
    });
  }

  /**
   * `_context-protocol` 읽기 통로. 경로에 그 폴더가 없으면 드라이브 루트의 것 아래로 본다.
   * 읽기만 하고, 바로가기는 `_context-protocol` 안을 가리킬 때만 따라간다.
   */
  async ontology(path: CfsPath): Promise<OntologyEntry> {
    this.assertInDrive(path, "EPERM");
    const full = path.segments.some(isOntologyName) ? path : { ...path, segments: [ONTOLOGY, ...path.segments] };
    const workspace = full.workspace ?? this.switched;
    const ops = this.mounts.raw ? await this.mounts.raw(full.drive!, workspace) : await this.mounts.get(full.drive!, workspace);
    if (!ops) throw new VfsError("ENOENT", formatPath(full));
    try {
      let inner = mountPath(full);
      let stat = await ops.stat(inner);
      for (let depth = 0; stat.kind === "symlink"; depth++) {
        const target = ops.readlink && depth < 8 ? await ops.readlink(inner) : undefined;
        if (target === undefined || !inOntology(target)) {
          throw new VfsError("EACCES", inner, { detail: `the link leaves ${ONTOLOGY}` });
        }
        inner = target;
        stat = await ops.stat(inner);
      }
      if (stat.kind === "dir") return { path: full, stat, entries: await ops.readdir(inner) };
      if (stat.kind === "native" && ops.text) {
        return { path: full, stat, data: new TextEncoder().encode((await ops.text(inner)).text) };
      }
      return { path: full, stat, data: await ops.read(inner) };
    } catch (error) {
      if (!isVfsError(error)) throw error;
      const shown = error.path.startsWith("/") ? formatPath(inside(full, error.path)) : error.path;
      throw new VfsError(error.code, shown, { detail: error.detail, cause: error });
    }
  }

  /** 두 경로가 같은 마운트인지. */
  sameMount(a: CfsPath, b: CfsPath): boolean {
    return this.mountKey(a) === this.mountKey(b);
  }

  async unlink(path: CfsPath, batch?: string): Promise<void> {
    this.assertInDrive(path, "EPERM");
    await this.at(path, (ops, inner) => ops.unlink(inner, batch));
    this.byPath.delete(this.pathKey(path));
  }

  async rmdir(path: CfsPath, batch?: string): Promise<void> {
    this.assertInDrive(path, "EPERM");
    await this.at(path, (ops, inner) => ops.rmdir(inner, batch));
  }

  /**
   * 선택 연산처럼 위에 없는 것을 부를 때 쓴다. 어댑터가 던진 VfsError 의 경로는
   * 마운트 안 경로라서 정본 표기로 바꿔 다시 던진다.
   */
  async at<T>(path: CfsPath, call: (ops: FileSystemOps, inner: string) => Promise<T>): Promise<T> {
    this.assertInDrive(path, "EPERM");
    if (!this.finishing && Date.now() >= this.deadline) {
      this.expired = true;
      throw new TimeLimit();
    }
    const ops = await this.mounts.get(path.drive!, path.workspace ?? this.switched);
    if (!ops) throw new VfsError("ENOENT", formatPath(path));
    try {
      return await call(ops, mountPath(path));
    } catch (error) {
      if (!isVfsError(error)) throw error;
      const shown = error.path.startsWith("/") ? formatPath(inside(path, error.path)) : error.path;
      throw new VfsError(error.code, shown, {
        detail: error.detail,
        candidates: error.candidates,
        cause: error,
      });
    }
  }

  /** 이번 exec 에서 읽은 판이 아직 현재 판인지. 읽은 적이 없으면 묻지 않는다. */
  private async current(path: CfsPath, ops: FileSystemOps, inner: string): Promise<boolean> {
    const known = await this.recall(path, ops, inner);
    return known !== undefined && known === (await follow(ops, inner)).version;
  }

  private assertInDrive(path: CfsPath, code: "EISDIR" | "EEXIST" | "EPERM"): void {
    if (path.drive === null) throw new VfsError(code, "/");
  }

  private mountKey(path: CfsPath): string {
    return `${path.workspace ?? this.switched ?? this.workspace ?? ""}/${path.drive}`;
  }

  private pathKey(path: CfsPath): string {
    return `${this.mountKey(path)}${mountPath(path)}`;
  }

  private remember(path: CfsPath, stat: Stat): void {
    this.byPath.set(this.pathKey(path), stat.version);
    this.byId.set(`${this.mountKey(path)}#${stat.id}`, stat.version);
  }

  /** 같은 파일을 다른 표기(대소문자, `이름~id8`, 바로가기)로 읽었으면 id 로 찾는다. */
  private async recall(path: CfsPath, ops: FileSystemOps, inner: string): Promise<string | undefined> {
    const direct = this.byPath.get(this.pathKey(path));
    if (direct !== undefined || this.byId.size === 0) return direct;
    try {
      const stat = await follow(ops, inner);
      return this.byId.get(`${this.mountKey(path)}#${stat.id}`);
    } catch (error) {
      if (isVfsError(error, "ENOENT")) return undefined;
      throw error;
    }
  }
}

/** 링크 대상의 마운트 안 경로. 대상을 알려 줄 수 없는 드라이브(원드라이브 바로가기 등)면 undefined 다. */
export async function linkTarget(ops: FileSystemOps, path: string): Promise<string | undefined> {
  try {
    return await ops.readlink?.(path);
  } catch (error) {
    if (isVfsError(error, "ENOTSUP")) return undefined;
    throw error;
  }
}

/** read, write 가 링크를 따라가므로 판도 대상의 것을 본다. */
export async function follow(ops: FileSystemOps, path: string): Promise<Stat> {
  let stat = await ops.stat(path);
  for (let depth = 0; stat.kind === "symlink" && depth < 8; depth++) {
    const target = await linkTarget(ops, path);
    if (target === undefined) break;
    path = target;
    stat = await ops.stat(path);
  }
  return stat;
}

/** 같은 마운트의 마운트 안 경로를 CfsPath 로 되돌린다. */
function inside(base: CfsPath, inner: string): CfsPath {
  return { ...base, segments: inner.split("/").filter((s) => s !== ""), trailingSlash: false };
}

function virtualDir(name: string): Stat {
  return { name, kind: "dir", size: 0, mtime: EPOCH, ctime: EPOCH, version: "", readOnly: true, id: `root:${name}` };
}
