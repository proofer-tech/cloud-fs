import assert from "node:assert/strict";
import { test } from "node:test";

import { MemoryAdapter } from "../src/adapters/memory/index.js";
import { createRegistry } from "../src/commands/index.js";
import { exec, type ExecOptions } from "../src/shell/exec.js";
import { staticMounts } from "../src/shell/fs.js";
import type { Dialect } from "../src/vfs/errors.js";
import { resolvePath } from "../src/vfs/path.js";

const text = (data: Uint8Array) => new TextDecoder().decode(data);

function setup() {
  const drive = new MemoryAdapter();
  const other = new MemoryAdapter();
  drive.seed("/docs/a.md", { data: "alpha\n" });
  drive.seed("/docs/sub/b.txt", { data: "beta\n" });
  other.seed("/in");
  const options: ExecOptions = {
    mounts: staticMounts({ G: drive, O: other }),
    registry: createRegistry(),
    cwd: resolvePath("G:/docs"),
  };
  const sh = async (command: string, shell: Dialect = "posix", stdin?: string) => {
    const result = await exec(command, { ...options, stdin }, shell);
    return { ...result, out: text(result.stdout) };
  };
  const out = async (command: string, shell: Dialect = "posix", stdin?: string) => {
    const result = await sh(command, shell, stdin);
    assert.deepEqual([result.stderr, result.exitCode], ["", 0], command);
    return result.out;
  };
  const read = async (path: string, from: MemoryAdapter = drive) => text(await from.read(path));
  const names = async (path: string, from: MemoryAdapter = drive) => (await from.readdir(path)).map((e) => e.name).sort();
  const trashed = async (from: MemoryAdapter = drive) => (await from.trash_list()).map((e) => e.originalPath).sort();
  const gone = async (path: string, from: MemoryAdapter = drive) => assert.rejects(from.stat(path), /ENOENT/, path);
  return { drive, other, options, sh, out, read, names, trashed, gone };
}

test("쓰기: 덮어쓰기, 덧붙이기, tee, echo, printf", async () => {
  const { out, read, sh } = setup();
  await out("echo one > f; echo -n two >> f; echo -e '\\tthree' >> f");
  assert.equal(await read("/docs/f"), "one\ntwo\tthree\n");
  await out("printf '%s=%03d\\n' x 7 y 8 > f");
  assert.equal(await read("/docs/f"), "x=007\ny=008\n");
  assert.equal(await out("printf '%-4s|%.1f|%x|%%\\n' 한 2.25 255"), "한 |2.3|ff|%\n");
  assert.deepEqual([...(await sh("printf '\\xff\\0101'")).stdout], [255, 8, 49]);
  assert.equal(await out("echo hi | tee t1 t2; echo yo | tee -a t1 > /dev/null"), "hi\n");
  assert.equal(await read("/docs/t1"), "hi\nyo\n");
  assert.equal(await read("/docs/t2"), "hi\n");
  assert.equal((await sh("echo x | tee nope/f")).exitCode, 1);
});

test("쓰기: cmd", async () => {
  const { out, read, drive } = setup();
  await out('echo {"a": 1} > j.json & echo "q" >> j.json & echo. >> j.json', "cmd");
  assert.equal(await read("/docs/j.json"), '{"a": 1}  \n"q"  \n \n');
  await out("type nul > empty.txt", "cmd");
  assert.equal(await read("/docs/empty.txt"), "");
  await out("copy nul empty2.txt", "cmd");
  assert.equal(await read("/docs/empty2.txt"), "");
  await drive.utimens("/docs/a.md", "2020-01-01T00:00:00Z");
  await out("copy /b a.md +,,", "cmd");
  assert.notEqual((await drive.stat("/docs/a.md")).mtime, "2020-01-01T00:00:00.000Z");
  assert.equal(await read("/docs/a.md"), "alpha\n");
});

test("쓰기: PowerShell", async () => {
  const { out, read, drive, sh } = setup();
  await out("Set-Content f one; Add-Content f two, three; 'four' | ac f", "powershell");
  assert.equal(await read("/docs/f"), "one\ntwo\nthree\nfour\n");
  await out("Set-Content -Path f -Value 'x' -NoNewline", "powershell");
  assert.equal(await read("/docs/f"), "x");
  await out("Write-Output a b | Out-File g; echo c | Out-File -Append g; 'd' >> g", "powershell");
  assert.equal(await read("/docs/g"), "a\nb\nc\nd\n");
  assert.equal(await out("'t' | Tee-Object -FilePath h", "powershell"), "t\n");
  assert.equal(await read("/docs/h"), "t\n");
  await out("New-Item n.txt -Value hi | Out-Null; ni -Path . -Name m.txt | Out-Null", "powershell");
  assert.equal(await read("/docs/n.txt"), "hi");
  assert.equal(await read("/docs/m.txt"), "");
  assert.equal((await sh("New-Item n.txt", "powershell")).exitCode, 1);
  await out("New-Item n.txt -Force | Out-Null", "powershell");
  assert.equal(await read("/docs/n.txt"), "");
  await out("(Get-Item a.md).LastWriteTime = '2021-02-03 04:05:06'", "powershell");
  assert.equal((await drive.stat("/docs/a.md")).mtime, "2021-02-03T04:05:06.000Z");
  await out("(Get-Item a.md).LastWriteTime = Get-Date", "powershell");
  assert.notEqual((await drive.stat("/docs/a.md")).mtime, "2021-02-03T04:05:06.000Z");
});

test("PowerShell 괄호 식: 읽은 내용을 바꿔 제자리에 쓴다", async () => {
  const { out, read, sh, drive } = setup();
  const ps = (command: string) => out(command, "powershell");
  drive.seed("/docs/l.txt", { data: "alpha\nbeta\nBeta 2\n" });
  await ps("(Get-Content l.txt) -replace 'beta','BETA' | Set-Content l.txt");
  assert.equal(await read("/docs/l.txt"), "alpha\nBETA\nBETA 2\n");
  // 연산자를 이어 붙이고, 줄을 바꾸고, 변수와 묶음 참조를 쓴다.
  await ps("$to = 'x'; (gc l.txt) -creplace 'beta', 'no' `\n -replace '^(\\w)(\\w+)',\n \"`${2}$to`$1\" |\n sc l.txt; Write-Output done");
  assert.equal(await read("/docs/l.txt"), "lphaxa\nETAxB\nETAxB 2\n");
  await ps("Set-Content l.txt a1, b2");
  assert.equal(await ps("(gc l.txt) -replace '(\\w)(\\d)','$2-${1}0-$0'\n(gc l.txt) -match 'b'; (gc l.txt) -join ','"), "1-a0-a1\n2-b0-b2\nb2\na1,b2\n");
  assert.equal(await ps("((gc l.txt) -replace 'a','(') -replace '\\(',')' # 끝"), ")1\nb2\n");
  assert.equal(await ps("(gci sub | select -exp Name) -replace 'b\\.','c.'"), "c.txt\n");
  // `-Raw` 는 줄로 나누지 않는다. 문자열 하나라 Set-Content 가 줄바꿈을 하나 붙인다.
  await ps("(gc l.txt -Raw) -replace '1\\nb','+' | Set-Content l.txt -NoNewline");
  assert.equal(await read("/docs/l.txt"), "a+2\n");
  await ps("(gc l.txt -Raw) -replace 'a','A' | Set-Content l.txt; (gc l.txt) -replace 'A','B' > r.txt");
  assert.equal(await read("/docs/l.txt"), "A+2\n\n");
  assert.equal(await read("/docs/r.txt"), "B+2\n\n");
  await ps("Write-Output a b | sc -NoNewline r.txt; gc -Raw l.txt | Out-File -NoNewline l2.txt");
  assert.deepEqual([await read("/docs/r.txt"), await read("/docs/l2.txt")], ["ab", "A+2\n\n"]);

  // 읽지 못했거나 식이 틀리면 뒤 명령이 원본을 비우지 않는다.
  for (const bad of ["(gc nope) -replace 'a','b' | sc l.txt", "(gc l.txt) -replace '(','b' | sc l.txt"]) {
    const result = await sh(bad, "powershell");
    assert.deepEqual([result.exitCode, result.out], [1, ""], bad);
    assert.notEqual(result.stderr, "", bad);
    assert.equal(await read("/docs/l.txt"), "A+2\n\n", bad);
  }
  for (const bad of ["(gc l.txt)", "(gc l.txt", "(gc l.txt) -replace", "(gc l.txt) -replace a", "(gc l.txt) -replace 'a','b' c", "(1) -replace 'a','b'",
    "(gc l.txt; gc r.txt) -replace 'a','b'", "gc l.txt | (gc r.txt) -replace 'a','b'"]) {
    const result = await sh(bad, "powershell");
    assert.deepEqual([result.exitCode, result.out], [1, ""], bad);
    assert.match(result.stderr, /^ParserError: /, bad);
  }
});

test("touch", async () => {
  const { out, read, drive, sh, gone } = setup();
  await out("touch new a.md");
  assert.equal(await read("/docs/new"), "");
  assert.equal(await read("/docs/a.md"), "alpha\n");
  await out("touch -d '2020-05-06 07:08' a.md; touch -r a.md new; touch -c missing; touch -t 202001020304.05 t");
  assert.equal((await drive.stat("/docs/a.md")).mtime, "2020-05-06T07:08:00.000Z");
  assert.equal((await drive.stat("/docs/new")).mtime, "2020-05-06T07:08:00.000Z");
  assert.equal((await drive.stat("/docs/t")).mtime, "2020-01-02T03:04:05.000Z");
  await gone("/docs/missing");
  assert.equal((await sh("touch nope/x")).exitCode, 1);
});

test("폴더: mkdir, rmdir", async () => {
  const { out, sh, names, trashed, drive } = setup();
  await out("mkdir one; mkdir -p p/q/r p/q; mkdir -pv v > log");
  assert.equal((await drive.stat("/docs/p/q/r")).kind, "dir");
  assert.equal((await sh("mkdir one")).stderr, "mkdir: one: File exists\n");
  assert.equal((await sh("mkdir x/y")).exitCode, 1);
  assert.equal((await sh("rmdir sub")).stderr, "rmdir: sub: Directory not empty\n");
  await out("rmdir one; rmdir -p p/q/r");
  assert.deepEqual(await names("/docs"), ["a.md", "log", "sub", "v"]);
  assert.ok((await trashed()).includes("/docs/p"));

  await out("mkdir c\\d\\e & md f & rmdir c\\d\\e & rd f", "cmd");
  assert.deepEqual(await names("/docs/c/d"), []);
  assert.equal((await sh("mkdir c", "cmd")).exitCode, 1);
  assert.equal((await sh("rmdir c", "cmd")).stderr, "The directory is not empty.\n");
  await out("rd /s /q c", "cmd");
  assert.ok((await trashed()).includes("/docs/c"));

  await out("mkdir ps\\a | Out-Null; md ps2 | Out-Null; New-Item -ItemType Directory ps3 | Out-Null; rmdir ps3", "powershell");
  assert.deepEqual(await names("/docs/ps"), ["a"]);
  assert.equal((await sh("mkdir ps2", "powershell")).exitCode, 1);
});

test("복사: cp, install", async () => {
  const { out, sh, read, names, other } = setup();
  await out("cp a.md a2; cp a.md sub; cp -r sub copy; cp -r sub copy; cp -r sub/. merged; cp a2 sub/b.txt copy");
  assert.equal(await read("/docs/sub/a.md"), "alpha\n");
  assert.deepEqual(await names("/docs/copy"), ["a.md", "a2", "b.txt", "sub"]);
  assert.deepEqual(await names("/docs/merged"), ["a.md", "b.txt"]);
  assert.match((await sh("cp sub x")).stderr, /-r not specified/);
  assert.equal((await sh("cp a.md a.md")).exitCode, 1);
  assert.equal((await sh("cp -r sub sub/inner")).exitCode, 1);
  assert.match((await sh("cp a.md a2 nope")).stderr, /is not a directory/);
  await out("echo old > k; cp -n a.md k");
  assert.equal(await read("/docs/k"), "old\n");
  await out("cp a.md k");
  assert.equal(await read("/docs/k"), "alpha\n");
  await out("cp -r sub O:/in; install -D a.md i/j/a");
  assert.equal(await read("/in/sub/b.txt", other), "beta\n");
  assert.equal(await read("/docs/i/j/a"), "alpha\n");
});

test("복사: cmd copy, xcopy, robocopy 와 Copy-Item", async () => {
  const { out, sh, read, names, other } = setup();
  assert.equal(await out("copy a.md c.md", "cmd"), "        1 file(s) copied.\n");
  await out("copy a.md + sub\\b.txt joined.txt", "cmd");
  assert.equal(await read("/docs/joined.txt"), "alpha\nbeta\n");
  await out("mkdir d & copy *.md d & copy sub d", "cmd");
  assert.deepEqual(await names("/docs/d"), ["a.md", "b.txt", "c.md"]);
  await out("copy d\\*.md d\\*.bak", "cmd");
  assert.deepEqual(await names("/docs/d"), ["a.bak", "a.md", "b.txt", "c.bak", "c.md"]);
  assert.equal((await sh("copy nope x", "cmd")).exitCode, 1);
  await out("xcopy sub x /e /i /y", "cmd");
  assert.deepEqual(await names("/docs/x"), ["b.txt"]);
  const robo = await sh("robocopy sub O:\\in\\r /e", "cmd");
  assert.equal(robo.exitCode, 1);
  assert.equal(await read("/in/r/b.txt", other), "beta\n");
  assert.equal((await sh("robocopy sub O:\\in\\r /e", "cmd")).exitCode, 0);

  await out("Copy-Item a.md p.md; cp sub ps -Recurse; Copy-Item sub empty; gci sub | Copy-Item -Destination d", "powershell");
  assert.equal(await read("/docs/p.md"), "alpha\n");
  assert.deepEqual(await names("/docs/ps"), ["b.txt"]);
  assert.deepEqual(await names("/docs/empty"), []);
  await out("Copy-Item a.md z.md -WhatIf", "powershell");
  assert.ok(!(await names("/docs")).includes("z.md"));
});

test("이동과 이름 바꾸기", async () => {
  const { out, sh, read, names, gone } = setup();
  await out("mv a.md A.md; mv A.md moved; mv moved sub; mv sub sub2");
  assert.equal(await read("/docs/sub2/moved"), "alpha\n");
  await gone("/docs/sub");
  await out("rename moved m.md sub2/moved; echo 1 > x; echo 2 > y; mv x y");
  assert.equal(await read("/docs/y"), "1\n");
  assert.equal(await read("/docs/sub2/m.md"), "alpha\n");
  assert.equal((await sh("mv sub2 sub2/in")).exitCode, 1);
  assert.equal((await sh("mv y y")).exitCode, 1);

  await out("ren y y.txt & move y.txt sub2 & ren sub2\\*.txt *.log", "cmd");
  assert.deepEqual(await names("/docs/sub2"), ["b.log", "m.md", "y.log"]);
  assert.equal((await sh("ren sub2\\b.log sub2\\c.log", "cmd")).exitCode, 1);

  await out("Rename-Item sub2 sub3; Move-Item sub3\\m.md .; ren m.md n.md", "powershell");
  assert.equal(await read("/docs/n.md"), "alpha\n");
  await out("echo z > z", "powershell");
  assert.equal((await sh("Move-Item z n.md", "powershell")).exitCode, 1);
  await out("Move-Item z n.md -Force", "powershell");
  assert.equal(await read("/docs/n.md"), "z\n");
});

test("마운트 사이 이동은 복사한 뒤 원본을 휴지통으로 보낸다", async () => {
  const { out, sh, read, names, trashed, gone, drive, other } = setup();
  await out("mv sub O:/in");
  assert.equal(await read("/in/sub/b.txt", other), "beta\n");
  await gone("/docs/sub");
  assert.deepEqual(await trashed(), ["/docs/sub", "/docs/sub/b.txt"]);
  await out("move a.md O:\\in", "cmd");
  assert.equal(await read("/in/a.md", other), "alpha\n");
  await out("Move-Item O:\\in\\a.md G:\\docs\\back.md", "powershell");
  assert.equal(await read("/docs/back.md"), "alpha\n");
  assert.deepEqual(await trashed(other), ["/in/a.md"]);

  // 하나라도 못 옮기면 원본이 남는다.
  drive.seed("/docs/keep/ok.txt", { data: "ok" });
  drive.seed("/docs/keep/doc", { kind: "native", data: "native" });
  const failed = await sh("mv keep O:/in");
  assert.equal(failed.exitCode, 1);
  assert.match(failed.stderr, /was kept/);
  assert.deepEqual(await names("/docs/keep"), ["doc", "ok.txt"]);
});

test("삭제는 모두 휴지통으로 간다", async () => {
  const { out, sh, names, trashed, drive } = setup();
  const seed = () => {
    for (const name of ["r1", "r2", "t/x.tmp", "t/y.log", "t/deep/z.tmp"]) drive.seed(`/docs/${name}`, { data: "1" });
  };
  seed();
  assert.match((await sh("rm t")).stderr, /Is a directory/);
  await out("rm r1; unlink r2; rm -rf t nothing; rm -f nothing2");
  assert.deepEqual(await names("/docs"), ["a.md", "sub"]);
  assert.deepEqual(await trashed(), [
    "/docs/r1", "/docs/r2", "/docs/t", "/docs/t/deep", "/docs/t/deep/z.tmp", "/docs/t/x.tmp", "/docs/t/y.log",
  ]);
  for (const command of ["rm -rf .", "rm -rf G:", "rm -rf sub/..", "rm -rf G:/", "rm -rf /", "rm -rf /g"]) assert.equal((await sh(command)).exitCode, 1, command);
  assert.deepEqual(await names("/docs"), ["a.md", "sub"]);
  assert.match((await sh("shred a.md")).stderr, /moved to trash/);
  assert.ok((await trashed()).includes("/docs/a.md"));

  seed();
  await out("del r1 & erase /q r2", "cmd");
  await out("del /s /q t\\*.tmp", "cmd");
  assert.deepEqual(await names("/docs/t"), ["deep", "y.log"]);
  assert.deepEqual(await names("/docs/t/deep"), []);
  assert.equal((await sh("del nothing", "cmd")).exitCode, 0);
  assert.equal((await sh("rd /s /q G:\\", "cmd")).exitCode, 1);
  await out("del /q t", "cmd");
  assert.deepEqual(await names("/docs/t"), ["deep"]);

  seed();
  await out("Remove-Item r1; rm r2 -Force; del t\\*.log; ri *.nothing", "powershell");
  assert.equal((await sh("Remove-Item t", "powershell")).exitCode, 1);
  await out("Remove-Item t -Recurse -WhatIf", "powershell");
  assert.deepEqual(await names("/docs/t"), ["deep", "x.tmp"]);
  await out("Remove-Item t -Recurse -Include *.tmp", "powershell");
  assert.deepEqual(await names("/docs/t"), ["deep"]);
  await out("gci t | Remove-Item -Recurse; rmdir t", "powershell");
  assert.equal((await sh("Remove-Item nothing -ErrorAction SilentlyContinue", "powershell")).stderr, "");
  assert.deepEqual(await names("/docs"), ["sub"]);
  assert.equal((await sh("Remove-Item G:\\ -Recurse -Force", "powershell")).exitCode, 1);
  assert.deepEqual(await names("/docs"), ["sub"]);
});

test("find -exec 로 새 명령을 부른다", async () => {
  const { out, names } = setup();
  await out("find . -name '*.txt' -exec cp {} copied \\;");
  await out("find . -name copied -exec rm {} +");
  assert.deepEqual(await names("/docs"), ["a.md", "sub"]);
});

test("충돌: exit 0, stderr 와 결과에 원본과 복사본 경로", async () => {
  const cases: [Dialect, string][] = [
    ["posix", "cat a.md > /dev/null && echo mine > a.md"],
    ["posix", "cat a.md | tee a.md"],
    ["posix", "cat a.md > /dev/null; cp sub/b.txt a.md"],
    ["cmd", "type a.md & copy sub\\b.txt a.md"],
    ["powershell", "Get-Content a.md; Set-Content a.md mine"],
  ];
  for (const [shell, command] of cases) {
    const { sh, drive, read } = setup();
    const original = drive.read.bind(drive);
    let changed = false;
    // 처음 읽은 직후에 남이 바꾼다.
    drive.read = async (path, offset, length) => {
      const data = await original(path, offset, length);
      if (!changed && path === "/docs/a.md") {
        changed = true;
        await drive.write(path, new TextEncoder().encode("theirs\n"));
      }
      return data;
    };
    const result = await sh(command, shell);
    assert.equal(result.exitCode, 0, command);
    assert.deepEqual(result.conflicts, [{ path: "G:/docs/a.md", copyPath: "G:/docs/a (1).md" }], command);
    assert.match(result.stderr, /conflict: G:\/docs\/a\.md .* saved as G:\/docs\/a \(1\)\.md/, command);
    drive.read = original;
    assert.equal(await read("/docs/a.md"), "theirs\n", command);
  }
});

test("스스로 바꾼 판은 충돌이 아니다", async () => {
  const { sh, drive } = setup();
  const result = await sh("cat a.md; touch a.md; echo 2 > a.md; mv a.md b.md; echo 3 > b.md");
  assert.deepEqual([result.conflicts, result.exitCode], [[], 0]);
  assert.equal(text(await drive.read("/docs/b.md")), "3\n");
});
