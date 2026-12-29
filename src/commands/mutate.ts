// 쓰기, 복사, 이동, 삭제 명령이 함께 쓰는 것: PowerShell 공통 매개변수, 확인 묻기,
// 폴더 만들기, 트리 복사, 트리를 휴지통으로 보내기.

import { UsageError, type Invocation, type OptionSpec } from "../shell/registry.js";
import { isVfsError, VfsError } from "../vfs/errors.js";
import { nfc } from "../vfs/names.js";
import type { Stat } from "../vfs/ops.js";
import { formatPath, type CfsPath } from "../vfs/path.js";
import { child, decoder, list, tryStat } from "./common.js";

export const PS_COMMON: OptionSpec[] = [
  { key: "force", powershell: ["-Force"] },
  { key: "erroraction", powershell: ["-ErrorAction", "-ea"], value: true },
  { key: "confirm", powershell: ["-Confirm"] },
  { key: "whatif", powershell: ["-WhatIf"] },
];

/** `-ErrorAction SilentlyContinue` 면 에러 문구를 내지 않는다. */
export function reporter(call: Invocation): (error: unknown, path?: string) => void {
  const action = call.value("erroraction")?.toLowerCase();
  if (action === "silentlycontinue" || action === "ignore" || action === "0") return () => {};
  return (error, path) => call.report(error, path);
}

/** 묻는 창이 없으므로 `-Confirm` 은 아무것도 하지 않고 거절한다. */
export function refuseConfirm(call: Invocation): void {
  if (call.has("confirm")) throw new UsageError("-Confirm cannot prompt here; run without it, or use -WhatIf to preview.");
}

/** `-i`, `/p` 의 대답은 표준 입력에서 한 줄씩 읽는다. 대답이 없으면 아니오다. */
export function confirmer(call: Invocation): (question: string) => boolean {
  let answers: string[] | undefined;
  return (question) => {
    answers ??= decoder.decode(call.stdin.read()).split("\n");
    call.stderr.write(`${question}\n`);
    return /^\s*y/i.test(answers.shift() ?? "");
  };
}

export const show = (call: Invocation, path: CfsPath) => formatPath(path, call.dialect);

export const parentOf = (path: CfsPath): CfsPath => ({ ...path, segments: path.segments.slice(0, -1), trailingSlash: false });

/** `inner` 가 `outer` 자신이거나 그 아래인지. */
export function within(call: Invocation, inner: CfsPath, outer: CfsPath): boolean {
  if (inner.drive === null || outer.drive === null || !call.fs.sameMount(inner, outer)) return false;
  return outer.segments.every((s, i) => nfc(s).toLowerCase() === nfc(inner.segments[i] ?? "").toLowerCase());
}

/** 중간 폴더까지 만든다. 이미 폴더면 그대로 둔다. 새로 만든 폴더를 돌려준다. */
export async function makeDirs(call: Invocation, path: CfsPath): Promise<CfsPath[]> {
  if (path.drive === null) throw new VfsError("EEXIST", "/");
  const made: CfsPath[] = [];
  for (let n = 0; n <= path.segments.length; n++) {
    const at = { ...path, segments: path.segments.slice(0, n), trailingSlash: false };
    const stat = await tryStat(call, at);
    if (!stat) {
      await call.fs.mkdir(at);
      made.push(at);
    } else if (stat.kind !== "dir" && stat.kind !== "symlink") {
      throw new VfsError(n === path.segments.length ? "EEXIST" : "ENOTDIR", formatPath(at));
    }
  }
  return made;
}

export interface RemoveHooks {
  report(error: unknown, label: string): void;
  /** false 면 남긴다. */
  confirm?(label: string, stat: Stat): boolean;
  removed?(label: string, stat: Stat): void;
}

/**
 * 폴더는 아래부터 하나씩 휴지통으로 보낸다. 남은 것이 있는 폴더는 지우지 않는다.
 * 바로가기는 따라 들어가지 않고 그 자체를 지운다. 전부 지웠으면 true.
 * 폴더를 지우면 안의 항목에 같은 batch 를 붙여, 폴더를 복원할 때 함께 되돌릴 수 있게 한다.
 */
export async function removeTree(
  call: Invocation,
  path: CfsPath,
  stat: Stat,
  label: string,
  hooks: RemoveHooks,
  batch: string | undefined = stat.kind === "dir" ? crypto.randomUUID() : undefined,
): Promise<boolean> {
  try {
    if (stat.kind === "dir") {
      let complete = true;
      for (const entry of await list(call, path)) {
        const inner = `${label.replace(/[/\\]$/, "")}${call.dialect === "posix" ? "/" : "\\"}${entry.name}`;
        complete = (await removeTree(call, entry.path, entry.stat, inner, hooks, batch)) && complete;
      }
      if (!complete || (hooks.confirm && !hooks.confirm(label, stat))) return false;
      await call.fs.rmdir(path, batch);
    } else {
      if (hooks.confirm && !hooks.confirm(label, stat)) return false;
      await call.fs.unlink(path, batch);
    }
  } catch (error) {
    hooks.report(error, label);
    return false;
  }
  hooks.removed?.(label, stat);
  return true;
}

export interface CopyOptions {
  recursive: boolean;
  /** 있는 파일을 덮어쓸지. */
  overwrite?: (to: CfsPath, target: Stat, source: Stat) => boolean;
  /** 수정 시각을 원본대로 둔다. */
  preserve?: boolean;
  /** 폴더 안에서 가져갈 파일. */
  filter?: (name: string) => boolean;
  /** 빈 폴더를 만들지 않는다(`xcopy /s`). */
  skipEmpty?: boolean;
  /** 폴더 안의 폴더를 건너뛴다(cmd `copy 폴더`). */
  filesOnly?: boolean;
  copied?(from: CfsPath, to: CfsPath, stat: Stat): void;
  report(error: unknown, path: CfsPath): void;
}

/** 수정 시각을 지정할 수 없는 드라이브에서는 시각만 새 것이 된다. */
async function keepTime(call: Invocation, path: CfsPath, mtime: string): Promise<void> {
  try {
    await call.fs.utimens(path, mtime);
  } catch (error) {
    if (!isVfsError(error, "ENOTSUP") && !isVfsError(error, "EROFS")) throw error;
  }
}

/** 파일 하나나 트리를 `to` 로 복사한다. 건너뛴 것 말고 실패가 하나도 없으면 true. */
export async function copyEntry(
  call: Invocation,
  from: CfsPath,
  stat: Stat,
  to: CfsPath,
  options: CopyOptions,
): Promise<boolean> {
  try {
    if (to.drive === null) throw new VfsError("EPERM", "/");
    if (stat.kind === "dir") return await copyDir(call, from, stat, to, options);

    const target = await tryStat(call, to);
    if (target) {
      if (target.id === stat.id && call.fs.sameMount(from, to)) {
        throw new VfsError("EINVAL", formatPath(to), { detail: "source and destination are the same file" });
      }
      if (target.kind === "dir") throw new VfsError("EISDIR", formatPath(to));
      if (options.overwrite && !options.overwrite(to, target, stat)) return true;
    }

    if (stat.kind === "symlink" && options.recursive) {
      const link = await call.fs.at(from, async (ops, inner) => {
        if (!ops.readlink) throw new VfsError("ENOTSUP", inner);
        return ops.readlink(inner);
      });
      if (!call.fs.sameMount(from, to)) {
        throw new VfsError("ENOTSUP", formatPath(from), { detail: "links cannot be copied to another drive" });
      }
      await call.fs.at(to, async (ops, inner) => {
        if (!ops.symlink) throw new VfsError("ENOTSUP", inner);
        await ops.symlink(link, inner);
      });
    } else if (target || !(await call.fs.copy(from, to))) {
      // 네이티브 문서는 읽으면 내보낸 사본이라, 원본을 대신할 수 없다.
      if (stat.kind === "native") {
        throw new VfsError("ENOTSUP", formatPath(from), {
          detail: "native documents can only be copied to a new name on the same drive; use cfs export",
        });
      }
      const data = await call.fs.read(from);
      if (target) await call.fs.write(to, data);
      else await call.fs.create(to, data, true);
    }
    if (options.preserve && stat.kind === "file") await keepTime(call, to, stat.mtime);
    options.copied?.(from, to, stat);
    return true;
  } catch (error) {
    options.report(error, from);
    return false;
  }
}

async function copyDir(call: Invocation, from: CfsPath, stat: Stat, to: CfsPath, options: CopyOptions): Promise<boolean> {
  if (within(call, to, from)) {
    throw new VfsError("EINVAL", formatPath(to), { detail: "cannot copy a directory into itself" });
  }
  const target = await tryStat(call, to);
  if (target && target.kind !== "dir") throw new VfsError("ENOTDIR", formatPath(to));
  const entries = await list(call, from);
  let made = target !== undefined;
  const make = async () => {
    if (made) return;
    await makeDirs(call, to);
    made = true;
    options.copied?.(from, to, stat);
  };
  if (!options.skipEmpty) await make();

  let complete = true;
  // 대소문자만 다른 이름이 둘이면 뒤의 것에 id 를 붙인다. 겹쳐 쓰지 않는다.
  const used = new Set<string>();
  for (const entry of entries) {
    const isDir = entry.stat.kind === "dir";
    if (isDir && options.filesOnly) continue;
    if (!isDir && options.filter && !options.filter(entry.name)) continue;
    let name = entry.name;
    if (used.has(nfc(name).toLowerCase())) name = `${name}~${entry.stat.id.slice(0, 8)}`;
    used.add(nfc(name).toLowerCase());
    // skipEmpty 면 아래에서 처음 복사하는 쪽이 폴더를 만든다.
    if (!isDir) await make();
    complete = (await copyEntry(call, entry.path, entry.stat, child(to, name), options)) && complete;
  }
  return complete;
}
