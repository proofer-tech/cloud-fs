// 시험에 쓰는 가짜 드라이브. 구글 드라이브처럼 같은 폴더의 같은 이름, 바로가기,
// 네이티브 문서, 휴지통을 흉내 낸다.
import { createHash } from "node:crypto";

import { VfsError } from "../../vfs/errors.js";
import { assertNameFree, checkNewName, copyName, findByName, nfc } from "../../vfs/names.js";
import type {
  Change,
  FileKind,
  OptionalOps,
  Quota,
  RequiredOps,
  SearchHit,
  ServiceOps,
  Stat,
  TextResult,
  TrashEntry,
  UploadTarget,
  Version,
  WriteResult,
} from "../../vfs/ops.js";

interface Node {
  id: string;
  name: string;
  kind: FileKind;
  data: Uint8Array;
  /** 링크가 가리키는 항목의 id */
  target?: string;
  parent?: Node;
  children: Node[];
  mtime: string;
  ctime: string;
  version: number;
  history: Version[];
  readOnly: boolean;
}

export interface SeedOptions {
  id?: string;
  kind?: FileKind;
  data?: string | Uint8Array;
  readOnly?: boolean;
}

const encode = (data: string | Uint8Array): Uint8Array =>
  typeof data === "string" ? new TextEncoder().encode(data) : data.slice();

export class MemoryAdapter implements RequiredOps, OptionalOps, ServiceOps {
  private nextId = 0;
  private readonly root: Node;
  private readonly trash: { node: Node; parent: Node; path: string; at: string }[] = [];
  private readonly log: Change[] = [];
  private readonly now: () => Date;
  private readonly totalBytes?: number;

  constructor(options: { now?: () => Date; totalBytes?: number } = {}) {
    this.now = options.now ?? (() => new Date());
    this.totalBytes = options.totalBytes;
    this.root = this.node("", "dir", {});
  }

  /**
   * 이름 검사 없이 항목을 심는다. 같은 이름 둘, NFD 이름, 네이티브 문서처럼
   * cloud-fs 로는 만들 수 없는 상태를 만들 때 쓴다. 중간 폴더는 만든다.
   */
  seed(path: string, options: SeedOptions = {}): Stat {
    const parts = split(path);
    const name = parts.pop();
    if (name === undefined) throw new VfsError("EINVAL", path);
    let dir = this.root;
    for (const part of parts) {
      dir = dir.children.find((c) => c.name === part) ?? this.attach(dir, this.node(part, "dir", {}));
    }
    const kind = options.kind ?? (options.data === undefined ? "dir" : "file");
    return this.toStat(this.attach(dir, this.node(name, kind, options)));
  }

  async stat(path: string): Promise<Stat> {
    return this.toStat(this.lookup(path, false));
  }

  async readdir(path: string): Promise<Stat[]> {
    return this.dirAt(path).children.map((c) => this.toStat(c));
  }

  async read(path: string, offset = 0, length?: number): Promise<Uint8Array> {
    const node = this.fileAt(path);
    if (offset < 0 || (length !== undefined && length < 0)) throw new VfsError("EINVAL", path);
    return node.data.slice(offset, length === undefined ? undefined : offset + length);
  }

  async write(path: string, bytes: Uint8Array, ifVersion?: string): Promise<WriteResult> {
    const { dir, name, node: found } = this.place(path);
    if (!found) return { stat: this.toStat(this.add(dir, name, "file", bytes, path)) };

    const node = this.follow(found, path);
    if (node.kind === "dir") throw new VfsError("EISDIR", path);
    this.assertWritable(node, path);
    if (ifVersion === undefined || ifVersion === String(node.version)) {
      this.setData(node, bytes);
      return { stat: this.toStat(node) };
    }
    const parent = node.parent!;
    const copy = this.add(parent, copyName(node.name, parent.children), "file", bytes, path);
    return { stat: this.toStat(copy), conflict: { path: pathOf(node), copyPath: pathOf(copy) } };
  }

  async create(path: string, bytes: Uint8Array | undefined, exclusive: boolean): Promise<Stat> {
    const { dir, name, node: found } = this.place(path);
    if (!found) return this.toStat(this.add(dir, name, "file", bytes ?? new Uint8Array(), path));
    if (exclusive) throw new VfsError("EEXIST", path);
    const node = this.follow(found, path);
    if (node.kind === "dir") throw new VfsError("EISDIR", path);
    if (bytes !== undefined) {
      this.assertWritable(node, path);
      this.setData(node, bytes);
    }
    return this.toStat(node);
  }

  async mkdir(path: string): Promise<Stat> {
    if (split(path).length === 0) throw new VfsError("EEXIST", path);
    const { dir, name, node } = this.place(path);
    if (node) throw new VfsError("EEXIST", path);
    return this.toStat(this.add(dir, name, "dir", new Uint8Array(), path));
  }

  async rename(from: string, to: string, replace = false): Promise<void> {
    const node = this.lookup(from, false);
    if (node === this.root) throw new VfsError("EPERM", from);
    this.assertWritable(node.parent!, from);
    const { dir, name, node: existing } = this.place(to);
    for (let up: Node | undefined = dir; up; up = up.parent) {
      if (up === node) throw new VfsError("EINVAL", to);
    }
    this.assertWritable(dir, to);
    const replaced = existing === node ? undefined : existing;
    // 덮어쓸 때는 대상의 이름을 이어 쓴다. `이름~id8` 로 골라도 접미사가 이름에 붙지 않는다.
    const newName = replaced?.name ?? checkNewName(name, to);

    if (replaced) {
      if (!replace) throw new VfsError("EEXIST", to);
      if (replaced.kind === "dir") {
        if (node.kind !== "dir") throw new VfsError("EISDIR", to);
        if (replaced.children.length > 0) throw new VfsError("ENOTEMPTY", to);
      } else if (node.kind === "dir") {
        throw new VfsError("ENOTDIR", to);
      }
      this.moveToTrash(replaced);
    } else {
      assertNameFree(dir.children, newName, to, node.id);
    }
    this.detach(node);
    node.name = newName;
    this.attach(dir, node);
    this.record(node);
  }

  async unlink(path: string): Promise<void> {
    const node = this.lookup(path, false);
    if (node.kind === "dir") throw new VfsError("EISDIR", path);
    this.assertWritable(node.parent!, path);
    this.moveToTrash(node);
  }

  async rmdir(path: string): Promise<void> {
    const node = this.lookup(path, false);
    if (node === this.root) throw new VfsError("EPERM", path);
    if (node.kind !== "dir") throw new VfsError("ENOTDIR", path);
    if (node.children.length > 0) throw new VfsError("ENOTEMPTY", path);
    this.assertWritable(node.parent!, path);
    this.moveToTrash(node);
  }

  async copy(from: string, to: string): Promise<Stat> {
    const source = this.fileAt(from);
    const { dir, name, node } = this.place(to);
    if (node) throw new VfsError("EEXIST", to);
    const copy = this.add(dir, name, source.kind, source.data, to);
    return this.toStat(copy);
  }

  async symlink(target: string, path: string): Promise<Stat> {
    const to = this.lookup(target, false);
    const { dir, name, node } = this.place(path);
    if (node) throw new VfsError("EEXIST", path);
    const link = this.add(dir, name, "symlink", new Uint8Array(), path);
    link.target = to.id;
    return this.toStat(link);
  }

  async readlink(path: string): Promise<string> {
    const node = this.lookup(path, false);
    if (node.kind !== "symlink") throw new VfsError("EINVAL", path);
    return pathOf(this.follow(node, path));
  }

  async utimens(path: string, mtime: string): Promise<void> {
    const node = this.lookup(path, true);
    this.assertWritable(node, path);
    const time = new Date(mtime);
    if (Number.isNaN(time.getTime())) throw new VfsError("EINVAL", path);
    node.mtime = time.toISOString();
    node.version++;
    this.record(node);
  }

  async search(root: string, text: string): Promise<SearchHit[]> {
    const needle = nfc(text).toLowerCase();
    const hits: SearchHit[] = [];
    const visit = (dir: Node) => {
      for (const node of dir.children) {
        const content = `${node.name}\n${new TextDecoder().decode(node.data)}`;
        if (nfc(content).toLowerCase().includes(needle)) hits.push({ path: pathOf(node), stat: this.toStat(node) });
        visit(node);
      }
    };
    visit(this.dirAt(root));
    return hits;
  }

  /** 가짜라서 형식 변환 없이 심은 내용을 그대로 준다. */
  async export(path: string, _format: string): Promise<Uint8Array> {
    const node = this.lookup(path, true);
    if (node.kind !== "native") throw new VfsError("EINVAL", path, { detail: "not a native document" });
    return node.data.slice();
  }

  /** 가짜라서 추출하지 않고 글자로 읽는다. */
  async text(path: string): Promise<TextResult> {
    return { text: new TextDecoder().decode(this.fileAt(path).data), via: "memory" };
  }

  async url(path: string): Promise<string> {
    return `memory://${this.lookup(path, true).id}`;
  }

  async upload_url(path: string, size?: number): Promise<UploadTarget> {
    const { dir, node } = this.place(path);
    this.assertWritable(node ?? dir, path);
    return {
      url: `memory://upload${path}`,
      method: "PUT",
      contentType: "application/octet-stream",
      ...(size === undefined ? {} : { headers: { "content-length": String(size) } }),
    };
  }

  async trash_list(): Promise<TrashEntry[]> {
    return this.trash.map((t) => ({ id: t.node.id, name: t.node.name, originalPath: t.path, trashedAt: t.at }));
  }

  async restore(id: string): Promise<Stat> {
    const index = this.trash.findIndex((t) => t.node.id === id);
    const entry = this.trash[index];
    if (!entry) throw new VfsError("ENOENT", id);
    for (let up: Node | undefined = entry.parent; up !== this.root; up = up.parent) {
      if (!up) throw new VfsError("ENOENT", entry.path, { detail: "parent folder is in the trash" });
    }
    assertNameFree(entry.parent.children, entry.node.name, entry.path);
    this.trash.splice(index, 1);
    this.attach(entry.parent, entry.node);
    this.record(entry.node);
    return this.toStat(entry.node);
  }

  async versions(path: string): Promise<Version[]> {
    return this.fileAt(path).history.map((v) => ({ ...v }));
  }

  async changes(cursor?: string): Promise<{ changes: Change[]; cursor: string }> {
    const from = cursor === undefined ? this.log.length : Number(cursor);
    if (!Number.isInteger(from) || from < 0) throw new VfsError("EINVAL", "/", { detail: "bad cursor" });
    return { changes: this.log.slice(from), cursor: String(this.log.length) };
  }

  async quota(): Promise<Quota> {
    return { used: this.usedBytes(this.root), ...(this.totalBytes === undefined ? {} : { total: this.totalBytes }) };
  }

  private node(name: string, kind: FileKind, options: SeedOptions): Node {
    const time = this.now().toISOString();
    const data = encode(options.data ?? "");
    const id = options.id ?? `mem${String(++this.nextId).padStart(5, "0")}`;
    return {
      id,
      name,
      kind,
      data,
      children: [],
      mtime: time,
      ctime: time,
      version: 1,
      history: [{ id: "1", mtime: time, size: data.length }],
      readOnly: options.readOnly ?? false,
    };
  }

  private attach(dir: Node, node: Node): Node {
    node.parent = dir;
    dir.children.push(node);
    return node;
  }

  private detach(node: Node): void {
    const siblings = node.parent!.children;
    siblings.splice(siblings.indexOf(node), 1);
    node.parent = undefined;
  }

  private add(dir: Node, name: string, kind: FileKind, data: Uint8Array, path: string): Node {
    this.assertWritable(dir, path);
    const valid = checkNewName(name, path);
    assertNameFree(dir.children, valid, path);
    this.assertSpace(data.length, path);
    const node = this.attach(dir, this.node(valid, kind, { data }));
    this.record(node);
    return node;
  }

  private setData(node: Node, bytes: Uint8Array): void {
    this.assertSpace(bytes.length - node.data.length, pathOf(node));
    node.data = bytes.slice();
    node.mtime = this.now().toISOString();
    node.version++;
    node.history.push({ id: String(node.version), mtime: node.mtime, size: bytes.length });
    this.record(node);
  }

  private moveToTrash(node: Node): void {
    const entry = { node, parent: node.parent!, path: pathOf(node), at: this.now().toISOString() };
    this.detach(node);
    this.trash.push(entry);
    this.log.push({ id: node.id, path: entry.path, removed: true, time: entry.at });
  }

  private record(node: Node): void {
    this.log.push({ id: node.id, path: pathOf(node), removed: false, time: this.now().toISOString() });
  }

  private assertWritable(node: Node, path: string): void {
    if (node.kind === "native") throw new VfsError("EROFS", path, { detail: "native documents are read-only" });
    if (node.readOnly) throw new VfsError("EACCES", path);
  }

  private assertSpace(added: number, path: string): void {
    if (this.totalBytes !== undefined && this.usedBytes(this.root) + added > this.totalBytes) {
      throw new VfsError("EQUOTA", path);
    }
  }

  private usedBytes(node: Node): number {
    return node.children.reduce((sum, c) => sum + c.data.length + this.usedBytes(c), 0);
  }

  private follow(node: Node, path: string): Node {
    if (node.kind !== "symlink") return node;
    const find = (dir: Node): Node | undefined => {
      for (const child of dir.children) {
        const found = child.id === node.target ? child : find(child);
        if (found) return found;
      }
      return undefined;
    };
    const target = find(this.root);
    if (!target) throw new VfsError("ENOENT", path);
    return this.follow(target, path);
  }

  private child(dir: Node, name: string, path: string): Node | undefined {
    return findByName(dir.children, name, path);
  }

  private lookup(path: string, followLast: boolean): Node {
    const parts = split(path);
    let node = this.root;
    for (const [i, part] of parts.entries()) {
      node = this.follow(node, path);
      if (node.kind !== "dir") throw new VfsError("ENOTDIR", path);
      const next = this.child(node, part, path);
      if (!next) throw new VfsError("ENOENT", path);
      node = i === parts.length - 1 && !followLast ? next : this.follow(next, path);
    }
    return node;
  }

  private tryLookup(path: string): Node | undefined {
    try {
      return this.lookup(path, true);
    } catch {
      return undefined;
    }
  }

  private dirAt(path: string): Node {
    const node = this.lookup(path, true);
    if (node.kind !== "dir") throw new VfsError("ENOTDIR", path);
    return node;
  }

  private fileAt(path: string): Node {
    const node = this.lookup(path, true);
    if (node.kind === "dir") throw new VfsError("EISDIR", path);
    return node;
  }

  /** 마지막 마디의 부모 폴더와, 있으면 그 항목을 찾는다. */
  private place(path: string): { dir: Node; name: string; node?: Node } {
    const parts = split(path);
    const name = parts.pop();
    if (name === undefined) return { dir: this.root, name: "", node: this.root };
    const dir = this.dirAt("/" + parts.join("/"));
    return { dir, name, node: this.child(dir, name, path) };
  }

  private toStat(node: Node): Stat {
    const isFile = node.kind === "file";
    return {
      name: node.name,
      kind: node.kind,
      size: isFile ? node.data.length : 0,
      mtime: node.mtime,
      ctime: node.ctime,
      version: String(node.version),
      ...(isFile ? { hash: { algorithm: "md5", value: createHash("md5").update(node.data).digest("hex") } } : {}),
      readOnly: node.readOnly || node.kind === "native",
      id: node.id,
      webUrl: `memory://${node.id}`,
    };
  }
}

function split(path: string): string[] {
  return path.split("/").filter((p) => p !== "");
}

function pathOf(node: Node): string {
  const names: string[] = [];
  for (let at = node; at.parent; at = at.parent) names.unshift(at.name);
  return "/" + names.join("/");
}
