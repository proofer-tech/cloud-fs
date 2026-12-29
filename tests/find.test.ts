import assert from "node:assert/strict";
import { test } from "node:test";

import { MemoryAdapter } from "../src/adapters/memory/index.js";
import { createRegistry } from "../src/commands/index.js";
import { exec, type ExecOptions } from "../src/shell/exec.js";
import { staticMounts } from "../src/shell/fs.js";
import type { Dialect } from "../src/vfs/errors.js";
import { resolvePath } from "../src/vfs/path.js";

const text = (data: Uint8Array) => new TextDecoder().decode(data);

async function setup() {
  const drive = new MemoryAdapter();
  drive.seed("/docs/a.md", { data: "alpha\n" });
  drive.seed("/docs/sub/b.txt", { data: "Beta 2\n" });
  drive.seed("/docs/sub/empty", { data: "" });
  await drive.symlink("/docs/sub", "/docs/link");
  const options: ExecOptions = { mounts: staticMounts({ G: drive }), registry: createRegistry(), cwd: resolvePath("G:/") };
  const sh = async (command: string, shell: Dialect | "auto" = "posix", stdin?: string) => {
    const result = await exec(command, { ...options, stdin }, shell);
    return { ...result, out: text(result.stdout) };
  };
  const out = async (command: string, shell: Dialect | "auto" = "posix") => {
    const result = await sh(command, shell);
    assert.equal(result.exitCode, 0, `${command}: ${result.stderr}`);
    return result.out;
  };
  return { drive, sh, out };
}

test("find: -exec 는 종료 코드가 조건이다", async () => {
  const { out } = await setup();
  assert.equal(await out("find docs -type f -exec grep -q zzz {} \\; -print"), "");
  assert.equal(await out("find docs -type f -exec grep -q alpha {} \\; -print"), "docs/a.md\n");
  assert.equal(await out("find docs -type f ! -exec grep -q alpha {} \\; -name '*.txt'"), "");
});

test("find: -type l, -lname, -quit, -prune, 쉼표, 괄호", async () => {
  const { out } = await setup();
  assert.equal(await out("find docs -type l"), "docs/link\n");
  assert.equal(await out("find docs -lname '*/sub' -printf '%f %y %l\\n'"), "link l /G/docs/sub\n");
  assert.equal(await out("find docs -type f -print -quit"), "docs/a.md\n");
  assert.equal(await out("find docs -quit"), "");
  assert.equal(await out("find docs -name sub -prune -o -type f -print"), "docs/a.md\n");
  assert.equal(await out("find docs -name a.md -print , -name b.txt -print"), "docs/a.md\ndocs/sub/b.txt\n");
  assert.equal(await out("find docs \\( -name '*.md' -o -name '*.txt' \\) -printf '%P|%h|%d|%s\\n'"), "a.md|docs|1|6\nsub/b.txt|docs/sub|2|7\n");
  assert.equal(await out("find docs -regex '.*/\\(a\\|b\\)\\.[a-z]+'"), "docs/a.md\ndocs/sub/b.txt\n");
});

test("대상이 사라진 링크가 있어도 ls -l 과 find 가 끝까지 보여 준다", async () => {
  const { sh, drive } = await setup();
  await drive.symlink("/docs/a.md", "/docs/broken");
  await drive.unlink("/docs/a.md");
  for (const command of ["ls -l docs", "find docs -maxdepth 1 -ls"]) {
    const result = await sh(command);
    assert.equal(result.exitCode, 1, command);
    assert.match(result.stderr, /docs\/broken: No such file or directory/);
    assert.match(result.out, /broken\n/);
    assert.match(result.out, /link -> .*docs\/sub\n/);
    assert.match(result.out, /sub\n/);
  }
});

test("find: -mmin, -newermt, -newer", async () => {
  const { out, drive } = await setup();
  await drive.utimens("/docs/a.md", "2020-01-01T00:00:00.000Z");
  assert.equal(await out("find docs -type f -mmin -5"), "docs/sub/b.txt\ndocs/sub/empty\n");
  assert.equal(await out("find docs -type f -mmin +5"), "docs/a.md\n");
  assert.equal(await out("find docs -type f ! -newermt 2021-01-01"), "docs/a.md\n");
  assert.equal(await out("find docs -type f -newermt '1 day ago' -name '*.txt'"), "docs/sub/b.txt\n");
  assert.equal(await out("find docs -type f -newer docs/a.md -name '*.txt'"), "docs/sub/b.txt\n");
});

test("find: -ls, -fprint, -execdir, -ok", async () => {
  const { out, sh, drive } = await setup();
  assert.match(await out("find docs -name a.md -ls"), /^ *\d+ +1 -rw-r--r-- +1 cfs +cfs +6 \w{3} [ \d]\d \d\d:\d\d docs\/a\.md\n$/);
  assert.equal(await out("find docs -name '*.md' -fprint list -o -name '*.txt' -fprint list; cat list"), "docs/a.md\ndocs/sub/b.txt\n");
  assert.equal(await out("find docs -name b.txt -execdir echo {} \\; -execdir cat b.txt \\;"), "./b.txt\nBeta 2\n");
  assert.equal(await out("find docs -type f -execdir echo {} +"), "./a.md\n./b.txt ./empty\n");

  const answered = await sh("find docs -type f -ok rm {} \\;", "posix", "y\nn\n");
  assert.match(answered.stderr, /^< rm \.\.\. docs\/a\.md > \? < rm \.\.\. docs\/sub\/b\.txt > \? /);
  assert.deepEqual((await drive.trash_list()).map((t) => t.name), ["a.md"]);
});

test("find: -delete 는 휴지통, -empty 는 네이티브 문서를 빼고, 잘못 쓴 식은 실행 전에 거절", async () => {
  const { sh, out, drive } = await setup();
  drive.seed("/docs/note", { kind: "native", data: "" });
  assert.equal(await out("find docs -type f -empty"), "docs/sub/empty\n");
  for (const command of ["find docs ! -delete", "find docs -delete -prune", "find docs -exec rm {}", "find docs -bogus", "find docs \\( -name a"]) {
    const result = await sh(command);
    assert.notEqual(result.exitCode, 0, command);
  }
  assert.deepEqual(await drive.trash_list(), []);
  await out("find docs/sub -delete");
  assert.deepEqual((await drive.trash_list()).map((t) => t.name).sort(), ["b.txt", "empty", "sub"]);
});

test("cmd for: %~ 경로 조각", async () => {
  const { out } = await setup();
  assert.equal(await out("for %I in (docs\\a.md) do @echo %~nxI", "cmd"), "a.md\n");
  assert.equal(await out("for %%f in (docs\\a.md) do echo %%~nf [%%~xf] %%~dpf %%~ff %%~zf", "cmd"), "a [.md] G:\\docs\\ G:\\docs\\a.md 6\n");
  assert.equal(await out('for %I in ("x y.txt" z) do echo %I %~I', "cmd"), '"x y.txt" x y.txt\nz z\n');
  assert.equal(await out("for %I in (docs\\*) do echo %~nxI", "cmd"), "a.md\n");
  assert.equal(await out("for /d %I in (docs\\*) do echo %~nxI", "cmd"), "link\nsub\n");
  assert.equal(await out("for /r docs %I in (*.txt) do echo %~pnxI", "cmd"), "\\docs\\sub\\b.txt\n");
  assert.equal(await out("for /l %I in (3,-1,1) do echo %I", "cmd"), "3\n2\n1\n");
  assert.equal(await out("for %I in (a,b) do (echo 1%I & echo 2%I)", "cmd"), "1a \n2a\n1b \n2b\n");
  assert.equal(await out("for %I in (1 2) do for %J in (x) do echo %I%J", "cmd"), "1x\n2x\n");
  assert.equal(await out("for %I in (docs\\a.md) do type %I", "auto"), "alpha\n");
});

test("cmd for: 파일 이름은 명령이 되지 않는다", async () => {
  const { sh, drive } = await setup();
  drive.seed("/bad/x & echo pwned", { data: "" });
  const result = await sh("for %I in (bad\\*) do echo %~nxI", "cmd");
  assert.equal(result.out, "x & echo pwned\n");
});
