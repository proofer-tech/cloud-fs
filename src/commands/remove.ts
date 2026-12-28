// 삭제: rm, unlink, shred, del, erase, rmdir /s, rd, Remove-Item. 모두 휴지통으로 보낸다.

import { getProperty } from "../shell/objects.js";
import { UsageError, type CommandRegistry, type Invocation } from "../shell/registry.js";
import { isVfsError, VfsError } from "../vfs/errors.js";
import type { Stat } from "../vfs/ops.js";
import { formatPath, type CfsPath } from "../vfs/path.js";
import {
  hasWildcard,
  list,
  missingOperand,
  nameMatcher,
  operands,
  PATH_OPTIONS,
  pathArgs,
  splitPattern,
  tryStat,
  walk,
} from "./common.js";
import { confirmer, PS_COMMON, refuseConfirm, removeTree, reporter, show, type RemoveHooks } from "./mutate.js";

/** 드라이브 루트와 마운트 목록은 지울 수 없다. 안의 것을 먼저 지우지 않게 미리 거절한다. */
function assertNotRoot(path: CfsPath): void {
  if (path.drive === null || path.segments.length === 0) {
    throw new VfsError("EPERM", formatPath(path), { detail: "refusing to remove a drive root" });
  }
}

async function rm(call: Invocation): Promise<number> {
  const force = call.has("force") && !call.has("interactive");
  const recursive = call.has("recursive");
  const names = await operands(call, call.args);
  if (names.length === 0) {
    if (force) return 0;
    missingOperand();
  }
  let status = 0;
  const ask = confirmer(call);
  const hooks: RemoveHooks = {
    report: (error, label) => {
      if (force && isVfsError(error, "ENOENT")) return;
      call.report(error, label);
      status = 1;
    },
    ...(call.has("interactive") ? { confirm: (label: string) => ask(`rm: remove '${label}'?`) } : {}),
    removed: (label, stat) => {
      if (call.has("verbose")) call.stdout.write(`removed ${stat.kind === "dir" ? "directory " : ""}'${label}'\n`);
    },
  };
  for (const name of names) {
    try {
      // `G:` 는 그 드라이브의 현재 위치라 `.` 과 같다.
      if (/(^|\/)\.\.?\/*$|^[A-Za-z]:$/.test(name)) throw new UsageError(`refusing to remove '.' or '..' directory: skipping '${name}'`);
      const path = call.resolve(name);
      const stat = await call.fs.stat(path);
      if (stat.kind === "dir") {
        if (!recursive && !call.has("directory")) throw new VfsError("EISDIR", name);
        assertNotRoot(path);
        if (!recursive) {
          await call.fs.rmdir(path);
          hooks.removed!(name, stat);
          continue;
        }
      }
      await removeTree(call, path, stat, name, hooks);
    } catch (error) {
      if (error instanceof UsageError) {
        call.stderr.write(`rm: ${error.message}\n`);
        status = 1;
      } else hooks.report(error, name);
    }
  }
  return status;
}

async function unlink(call: Invocation): Promise<number> {
  const names = await operands(call, call.args);
  if (names.length === 0) missingOperand();
  if (names.length > 1) throw new UsageError(`extra operand '${names[1]}'`);
  try {
    await call.fs.unlink(call.resolve(names[0]!));
    return 0;
  } catch (error) {
    call.report(error, names[0]);
    return 1;
  }
}

/** 덮어써 지우는 일은 하지 않는다. 휴지통으로 보내고 그렇게 했다고 알린다. */
async function shred(call: Invocation): Promise<number> {
  const names = await operands(call, call.args);
  if (names.length === 0) missingOperand();
  let status = 0;
  for (const name of names) {
    try {
      await call.fs.unlink(call.resolve(name));
      call.stderr.write(`cfs: shred: ${name}: not overwritten; moved to trash\n`);
    } catch (error) {
      call.report(error, name);
      status = 1;
    }
  }
  return status;
}

/** cmd `del`. 폴더를 주면 그 안의 파일만 지운다. `/s` 는 아래 폴더의 파일까지다. */
async function del(call: Invocation): Promise<number> {
  if (call.args.length === 0) throw new UsageError("The syntax of the command is incorrect.");
  const recursive = call.has("recurse");
  const attribute = call.value("attribute")?.replace(":", "").toLowerCase();
  const ask = confirmer(call);
  let status = 0;

  for (const arg of call.args) {
    let { dir, pattern } = splitPattern(arg);
    let found = 0;
    const remove = async (path: CfsPath, stat: Stat) => {
      if (stat.kind === "dir") return;
      if (attribute === "r" && !stat.readOnly) return;
      if (attribute === "-r" && stat.readOnly) return;
      found++;
      try {
        if (call.has("prompt") && !ask(`${show(call, path)}, Delete (Y/N)?`)) return;
        if (stat.readOnly && stat.kind === "file" && !call.has("force")) throw new VfsError("EACCES", formatPath(path));
        await call.fs.unlink(path);
        if (recursive && !call.has("quiet")) call.stdout.write(`Deleted file - ${show(call, path)}\n`);
      } catch (error) {
        call.report(error, show(call, path));
        status = 1;
      }
    };
    try {
      if (pattern === undefined) {
        const stat = await tryStat(call, call.resolve(arg));
        if (stat?.kind === "dir") pattern = "*";
        else if (recursive) {
          // `del /s 이름` 은 아래 폴더의 같은 이름까지 지운다.
          const at = Math.max(arg.lastIndexOf("/"), arg.lastIndexOf("\\"), arg.lastIndexOf(":"));
          [dir, pattern] = [at < 0 ? "." : arg.slice(0, at + 1), arg.slice(at + 1)];
        } else if (stat) await remove(call.resolve(arg), stat);
      }
      if (pattern !== undefined) {
        const matches = nameMatcher(pattern);
        for (const start of hasWildcard(dir) ? await call.glob(dir) : [dir]) {
          const root = call.resolve(start);
          const options = {
            maxDepth: recursive ? undefined : 1,
            onError: (error: unknown, label: string) => {
              call.report(error, label);
              status = 1;
            },
          };
          for await (const e of walk(call, root, formatPath(root), options)) {
            if (matches(e.name)) await remove(e.path, e.stat);
          }
        }
      }
      if (found === 0 && status === 0) {
        const path = call.resolve(arg);
        // cmd 는 지울 파일이 없어도 종료 값이 0 이다.
        call.stderr.write(`Could Not Find ${show(call, path)}\n`);
      }
    } catch (error) {
      call.report(error, arg);
      status = 1;
    }
  }
  return status;
}

/** cmd `rmdir`, `rd`. `/s` 가 없으면 빈 폴더만 지운다. */
async function rd(call: Invocation): Promise<number> {
  const names = await operands(call, call.args);
  if (names.length === 0) throw new UsageError("The syntax of the command is incorrect.");
  let status = 0;
  const report = (error: unknown, label: string) => {
    call.report(error, label);
    status = 1;
  };
  for (const name of names) {
    try {
      const path = call.resolve(name);
      const stat = await call.fs.stat(path);
      if (stat.kind !== "dir") throw new VfsError("ENOTDIR", name);
      assertNotRoot(path);
      if (call.has("recurse")) await removeTree(call, path, stat, name, { report });
      else await call.fs.rmdir(path);
    } catch (error) {
      report(error, name);
      // cmd 의 rmdir 은 비어 있지 않은 폴더에 ERROR_DIR_NOT_EMPTY(145)를 돌려준다.
      if (isVfsError(error, "ENOTEMPTY")) status = 145;
    }
  }
  return status;
}

async function removeItem(call: Invocation): Promise<number> {
  refuseConfirm(call);
  const given = [...call.values("path"), ...call.args, ...call.values("literal")];
  const objects = given.length === 0 ? call.stdin.readObjects() : undefined;
  if (given.length === 0 && objects === undefined) missingOperand();
  const literal = call.values("literal");
  const report = reporter(call);
  let status = 0;
  const fail = (error: unknown, label: string) => {
    report(error, label);
    status = 1;
  };

  const targets: string[] = [];
  if (objects) targets.push(...objects.map((o) => String(getProperty(o, "FullName") ?? getProperty(o, "Path") ?? "")).filter(Boolean));
  else {
    for (const input of await pathArgs(call, call.args)) {
      // 맞는 것이 없는 와일드카드는 할 일이 없다.
      if (!literal.includes(input) && hasWildcard(input) && !(await tryStat(call, call.resolve(input)))) continue;
      targets.push(input);
    }
  }

  const only = call.values("filter").map(nameMatcher);
  const include = call.values("include").map(nameMatcher);
  const exclude = call.values("exclude").map(nameMatcher);
  const filtered = only.length + include.length + exclude.length > 0;
  const matches = (name: string) =>
    only.every((m) => m(name)) && (include.length === 0 || include.some((m) => m(name))) && !exclude.some((m) => m(name));
  const recurse = call.has("recurse");

  const remove = async (path: CfsPath, stat: Stat, label: string): Promise<void> => {
    assertNotRoot(path);
    if (stat.kind === "file" && stat.readOnly && !call.has("force")) throw new VfsError("EACCES", formatPath(path));
    if (stat.kind === "dir" && !recurse && (await list(call, path)).length > 0) {
      throw new VfsError("ENOTEMPTY", formatPath(path), { detail: "use -Recurse to remove its contents" });
    }
    if (call.has("whatif")) {
      call.stdout.write(`What if: Performing the operation "Remove ${stat.kind === "dir" ? "Directory" : "File"}" on target "${show(call, path)}".\n`);
    } else await removeTree(call, path, stat, label, { report: fail });
  };
  /** 거르는 조건이 있으면 맞는 것만 지운다. 안 맞는 폴더는 `-Recurse` 일 때 안을 본다. */
  const visit = async (path: CfsPath, stat: Stat, label: string): Promise<void> => {
    if (!filtered || matches(stat.name)) return remove(path, stat, label);
    if (stat.kind !== "dir" || !recurse) return;
    for (const e of await list(call, path)) await visit(e.path, e.stat, show(call, e.path));
  };

  for (const target of targets) {
    try {
      const path = call.resolve(target);
      await visit(path, await call.fs.stat(path), target);
    } catch (error) {
      fail(error, target);
    }
  }
  return status;
}

export function registerRemove(registry: CommandRegistry): void {
  const flag = (key: string, ...posix: string[]) => ({ key, posix });
  registry.register({
    names: { posix: ["rm"] },
    options: [
      flag("recursive", "-r", "-R", "--recursive"),
      flag("force", "-f", "--force"),
      flag("directory", "-d", "--dir"),
      flag("verbose", "-v", "--verbose"),
      flag("interactive", "-i", "-I"),
      flag("onefs", "--one-file-system", "--preserve-root"),
    ],
    run: rm,
  });
  registry.register({ names: { posix: ["unlink"] }, run: unlink });
  registry.register({
    names: { posix: ["shred"] },
    options: [
      flag("force", "-f", "--force"),
      flag("remove", "-u", "--remove"),
      flag("zero", "-z", "--zero"),
      flag("verbose", "-v", "--verbose"),
      { key: "iterations", posix: ["-n", "--iterations"], value: true },
    ],
    run: shred,
  });
  registry.register({
    names: { cmd: ["del", "erase"] },
    options: [
      { key: "prompt", cmd: ["/p"] },
      { key: "force", cmd: ["/f"] },
      { key: "recurse", cmd: ["/s"] },
      { key: "quiet", cmd: ["/q"] },
      { key: "attribute", cmd: ["/a"], value: true },
    ],
    noGlob: true,
    run: del,
  });
  registry.register({
    names: { cmd: ["rmdir", "rd"] },
    options: [{ key: "recurse", cmd: ["/s"] }, { key: "quiet", cmd: ["/q"] }],
    run: rd,
  });
  registry.register({
    names: { powershell: ["Remove-Item"] },
    options: [
      ...PATH_OPTIONS,
      ...PS_COMMON,
      { key: "recurse", powershell: ["-Recurse"] },
      { key: "filter", powershell: ["-Filter"], value: true },
      { key: "include", powershell: ["-Include"], value: true },
      { key: "exclude", powershell: ["-Exclude"], value: true },
    ],
    noGlob: true,
    run: removeItem,
  });
}
