// 폴더: mkdir, md, rmdir. cmd 의 `rmdir`, `rd` 는 트리째 지우기가 있어 `remove.ts` 에,
// PowerShell 의 `New-Item -ItemType Directory` 는 `write.ts` 에 있다.

import { UsageError, type CommandRegistry, type Invocation } from "../shell/registry.js";
import { isVfsError } from "../vfs/errors.js";
import { missingOperand, operands, tryStat } from "./common.js";
import { makeDirs, parentOf, show } from "./mutate.js";

async function mkdir(call: Invocation): Promise<number> {
  const names = await operands(call, call.args);
  if (names.length === 0) {
    if (call.dialect === "cmd") throw new UsageError("The syntax of the command is incorrect.");
    missingOperand();
  }
  // cmd 는 중간 폴더를 저절로 만든다. 있는 폴더는 에러다.
  const parents = call.has("parents");
  if (call.has("mode")) call.stderr.write("cfs: mkdir: permissions are not changed; -m ignored\n");
  let status = 0;
  for (const name of names) {
    try {
      const path = call.resolve(name);
      let made = [path];
      if (parents) made = await makeDirs(call, path);
      else {
        if (call.dialect === "cmd" && !(await tryStat(call, path))) await makeDirs(call, parentOf(path));
        await call.fs.mkdir(path);
      }
      if (call.has("verbose")) for (const at of made) call.stdout.write(`mkdir: created directory '${show(call, at)}'\n`);
    } catch (error) {
      call.report(error, name);
      status = 1;
    }
  }
  return status;
}

async function rmdir(call: Invocation): Promise<number> {
  const names = await operands(call, call.args);
  if (names.length === 0) missingOperand();
  let status = 0;
  for (const name of names) {
    // `-p a/b` 는 a/b 를 지운 뒤 a 를 지운다.
    const steps = [name.replace(/(?<=.)\/+$/, "")];
    if (call.has("parents")) {
      for (let at = steps[0]!.lastIndexOf("/"); at > 0; at = steps.at(-1)!.lastIndexOf("/")) {
        const above = steps.at(-1)!.slice(0, at);
        if (/^([A-Za-z]:|\/[A-Za-z]|\/mnt(\/[A-Za-z])?|\.|\.\.)$/.test(above)) break;
        steps.push(above);
      }
    }
    for (const step of steps) {
      try {
        await call.fs.rmdir(call.resolve(step));
        if (call.has("verbose")) call.stdout.write(`rmdir: removing directory, '${step}'\n`);
      } catch (error) {
        if (!(call.has("ignore") && isVfsError(error, "ENOTEMPTY"))) {
          call.report(error, step);
          status = 1;
        }
        break;
      }
    }
  }
  return status;
}

export function registerFolder(registry: CommandRegistry): void {
  registry.register({
    names: { posix: ["mkdir"] },
    options: [
      { key: "parents", posix: ["-p", "--parents"] },
      { key: "verbose", posix: ["-v", "--verbose"] },
      { key: "mode", posix: ["-m", "--mode"], value: true },
    ],
    run: mkdir,
  });
  registry.register({ names: { cmd: ["mkdir", "md"] }, run: mkdir });
  registry.register({
    names: { posix: ["rmdir"] },
    options: [
      { key: "parents", posix: ["-p", "--parents"] },
      { key: "verbose", posix: ["-v", "--verbose"] },
      { key: "ignore", posix: ["--ignore-fail-on-non-empty"] },
    ],
    run: rmdir,
  });
}
