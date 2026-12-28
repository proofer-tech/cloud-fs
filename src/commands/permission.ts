// 권한 보기(`명령어-목록` 8절): icacls, cacls, getfacl, Get-Acl. 읽기 전용 여부만 알고 아무것도 바꾸지 않는다.
// `ls -l` 과 `stat -c %A` 는 `list.ts`, `exist.ts` 가 같은 비트를 보인다.

import { UsageError, type CommandRegistry, type Invocation } from "../shell/registry.js";
import type { Stat } from "../vfs/ops.js";
import { formatPath, type CfsPath } from "../vfs/path.js";
import { entryJson, JSON_OPTION, missingOperand, operands, PATH_OPTIONS, pathArgs, pipedPaths, takeJson, walk, writeJson } from "./common.js";
import { modeText } from "./exist.js";

/** 인자의 항목을 차례로 본다. 실패한 것은 알리고 센다. */
async function each(call: Invocation, names: string[], show: (path: CfsPath, stat: Stat) => void): Promise<number> {
  let failed = 0;
  for (const name of names) {
    try {
      const path = call.resolve(name);
      show(path, await call.fs.stat(path));
    } catch (error) {
      call.report(error, name);
      failed++;
    }
  }
  return failed;
}

async function icacls(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  const names: string[] = [];
  let recursive = false;
  for (const arg of args) {
    // `/g/a` 는 G 드라이브의 경로다. `/grant`, `/remove:g` 처럼 `/` 가 하나뿐인 것만 스위치로 읽는다.
    if (!/^\/[A-Za-z]+(:.*)?$/.test(arg)) {
      names.push(arg);
      continue;
    }
    if (/^\/t$/i.test(arg)) recursive = true;
    else if (!/^\/[clq]$/i.test(arg)) {
      throw new UsageError(`cfs only shows permissions; '${arg}' would change them, and drive sharing is never changed`);
    }
  }
  if (names.length === 0) missingOperand();
  const found: unknown[] = [];
  let processed = 0;
  let failed = 0;
  const show = (path: CfsPath, stat: Stat) => {
    processed++;
    if (json) found.push(entryJson(path, stat));
    else call.stdout.write(`${formatPath(path, call.dialect)} cfs:(${stat.readOnly ? "R" : "R,W"})\n`);
  };
  for (const name of await operands(call, names)) {
    try {
      const path = call.resolve(name);
      const stat = await call.fs.stat(path);
      show(path, stat);
      if (!recursive || stat.kind !== "dir") continue;
      const onError = (error: unknown, label: string) => {
        call.report(error, label);
        failed++;
      };
      for await (const entry of walk(call, path, formatPath(path), { onError })) show(entry.path, entry.stat);
    } catch (error) {
      call.report(error, name);
      failed++;
    }
  }
  if (json) writeJson(call, found);
  else call.stdout.write(`\nSuccessfully processed ${processed} files; Failed processing ${failed} files\n`);
  return failed > 0 ? 1 : 0;
}

async function getfacl(call: Invocation): Promise<number> {
  if (call.args.length === 0) missingOperand();
  const failed = await each(call, call.args, (path, stat) => {
    const mode = modeText(stat);
    call.stdout.write(
      `# file: ${formatPath(path)}\n# owner: cfs\n# group: cfs\nuser::${mode.slice(1, 4)}\ngroup::${mode.slice(4, 7)}\nother::${mode.slice(7)}\n\n`,
    );
  });
  return failed > 0 ? 1 : 0;
}

async function getAcl(call: Invocation): Promise<number> {
  const { json, args } = takeJson(call);
  const piped = pipedPaths(call);
  let names = piped ?? (await pathArgs(call, args));
  if (!piped && names.length === 0) names = ["."];
  const found: unknown[] = [];
  const failed = await each(call, names, (path, stat) => {
    const access = stat.readOnly ? "Read" : "Read, Write";
    if (json) found.push({ path: formatPath(path), readOnly: stat.readOnly, access });
    else {
      call.stdout.writeObject({
        properties: { Path: formatPath(path, "powershell"), Owner: "cfs", Access: access },
        view: ["Path", "Owner", "Access"],
      });
    }
  });
  if (json) writeJson(call, found);
  return failed > 0 ? 1 : 0;
}

export function registerPermission(registry: CommandRegistry): void {
  registry.register({
    names: { posix: ["icacls", "cacls"], cmd: ["icacls", "cacls"], powershell: ["icacls", "cacls"] },
    raw: true,
    run: icacls,
  });
  registry.register({ names: { posix: ["getfacl"] }, run: getfacl });
  registry.register({
    names: { powershell: ["Get-Acl"] },
    options: [...PATH_OPTIONS, JSON_OPTION],
    noGlob: true,
    run: getAcl,
  });
}
