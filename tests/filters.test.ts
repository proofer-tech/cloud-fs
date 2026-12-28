import assert from "node:assert/strict";
import { test } from "node:test";

import { MemoryAdapter } from "../src/adapters/memory/index.js";
import { createRegistry } from "../src/commands/index.js";
import { runGnu } from "../src/gnu/wasm.js";
import { exec, type ExecOptions } from "../src/shell/exec.js";
import { staticMounts } from "../src/shell/fs.js";
import type { Dialect } from "../src/vfs/errors.js";
import { resolvePath } from "../src/vfs/path.js";

const text = (data: Uint8Array) => new TextDecoder().decode(data);

function setup() {
  const drive = new MemoryAdapter();
  drive.seed("/docs/a.md", { data: "alpha\nbeta\ngamma\n" });
  drive.seed("/docs/b.txt", { data: "가나다\n나비\n" });
  drive.seed("/docs/sub/c.md", { data: "x".repeat(3000) });
  const registry = createRegistry();
  const options: ExecOptions = { mounts: staticMounts({ G: drive }), registry, cwd: resolvePath("G:/docs") };
  const sh = async (command: string, shell: Dialect = "posix", stdin?: string) => {
    const result = await exec(command, { ...options, stdin }, shell);
    return { ...result, out: text(result.stdout) };
  };
  const out = async (command: string, shell: Dialect = "posix", stdin?: string) => {
    const result = await sh(command, shell, stdin);
    assert.deepEqual([result.stderr, result.exitCode], ["", 0], command);
    return result.out;
  };
  const read = async (path: string) => text(await drive.read(path));
  const names = async (path: string) => (await drive.readdir(path)).map((e) => e.name).sort();
  return { drive, registry, sh, out, read, names };
}

const DIFF = "--- a/a.md\n+++ b/a.md\n@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma\n";

test("sort, uniq, cut, tr", async () => {
  const { out, sh, read } = setup();
  assert.equal(await out("sort -r a.md"), "gamma\nbeta\nalpha\n");
  assert.equal(await out("sort -t: -k2,2n", "posix", "a:10\nb:9\nc:1\n"), "c:1\nb:9\na:10\n");
  assert.equal(await out("sort | uniq -c | sort -rn | head -1", "posix", "b\na\nb\n"), "      2 b\n");
  assert.equal(await out("echo zeta | sort - a.md"), "alpha\nbeta\ngamma\nzeta\n");
  assert.equal(await out("cut -d: -f2 --output-delimiter=-", "posix", "a:b:c\n"), "b\n");
  assert.equal(await out("cut -c1 b.txt; tr 가 나 < b.txt"), "가\n나\n나나다\n나비\n");
  assert.equal(await out("tr -d '[:space:]' < a.md | tr a-z A-Z"), "ALPHABETAGAMMA");
  await out("sort -r a.md -o a.md");
  assert.equal(await read("/docs/a.md"), "gamma\nbeta\nalpha\n");
  const missing = await sh("sort nope");
  assert.deepEqual([missing.exitCode, missing.stderr], [2, "sort: cannot read: nope: No such file or directory\n"]);
  assert.equal(await out("sort /r a.md & type a.md | sort /+2 /o s.txt", "cmd"), "gamma\nbeta\nalpha\n");
  assert.equal(await read("/docs/s.txt"), "gamma\nbeta\nalpha\n");
});

test("xargs 는 해석기의 명령을 부른다", async () => {
  const { out, sh, names } = setup();
  assert.equal(await out("ls *.md *.txt | xargs wc -l"), " 3 a.md\n 2 b.txt\n 5 total\n");
  assert.equal(await out("xargs", "posix", "a 'b c' \\\"d\n e\n"), 'a b c "d e\n');
  assert.equal(await out("xargs -n 2 echo -", "posix", "1 2 3"), "- 1 2\n- 3\n");
  assert.equal(await out("xargs -I{} echo '[{}|{}]'", "posix", " a b\nc\n"), "[a b|a b]\n[c|c]\n");
  assert.equal(await out("find . -name '*.md' -print0 | xargs -0 -L1 basename"), "a.md\nc.md\n");
  assert.equal(await out("xargs -d , -r echo; xargs -r echo none", "posix", "a,b"), "a b\n");
  assert.equal((await sh("echo nope a.md | xargs cat")).exitCode, 123);
  assert.equal((await sh("echo a | xargs nosuch")).exitCode, 127);
  assert.equal((await sh("xargs echo", "posix", "it's")).exitCode, 1);
  await out("ls *.txt | xargs rm");
  assert.deepEqual(await names("/docs"), ["a.md", "sub"]);
});

test("sed: 문법", async () => {
  const { out, sh } = setup();
  const cases: [string, string][] = [
    ["sed -n 2,3p a.md", "beta\ngamma\n"],
    ["sed '1!G;h;$!d' a.md", "gamma\nbeta\nalpha\n"],
    ["sed ':a;N;$!ba;s/\\n/,/g' a.md", "alpha,beta,gamma\n"],
    ["sed -E 's/^(.)(.*)/\\U\\1\\E\\2/' a.md", "Alpha\nBeta\nGamma\n"],
    ["sed 's/a/_/2g; \\%BETA%Id' a.md", "alph_\ngamm_\n"],
    ["sed -z 's/\\n/;/g' a.md", "alpha;beta;gamma;"],
    ["sed -s -n '1p;$=' a.md b.txt", "alpha\n3\n가나다\n2\n"],
    ["sed '/beta/{i\\\nin\nc changed\n}' a.md", "alpha\nin\nchanged\ngamma\n"],
    ["sed 'y/abc/xyz/;$a end' a.md", "xlphx\nyetx\ngxmmx\nend\n"],
    ["sed 's/./X/' b.txt", "X나다\nX비\n"],
    ["sed '1r G:/docs/b.txt' a.md", "alpha\n가나다\n나비\nbeta\ngamma\n"],
    ["echo 1d | sed -f - a.md", "beta\ngamma\n"],
    ["sed -n F /g/docs/a.md | sort -u", "/g/docs/a.md\n"],
  ];
  for (const [command, expected] of cases) assert.equal(await out(command), expected, command);
  assert.equal((await sh("sed 2q5 a.md")).exitCode, 5);
  const bad = await sh("sed p nope a.md | head -1");
  assert.deepEqual([bad.out, bad.stderr], ["alpha\n", "sed: can't read nope: No such file or directory\n"]);
});

test("sed: w 파일과 -i 는 바뀐 파일만 쓴다", async () => {
  const { out, sh, read, names, drive } = setup();
  const before = (await drive.stat("/docs/b.txt")).version;
  await out("sed -i.bak -e 's/beta/BETA/w hits' a.md b.txt");
  assert.equal(await read("/docs/a.md"), "alpha\nBETA\ngamma\n");
  assert.equal(await read("/docs/a.md.bak"), "alpha\nbeta\ngamma\n");
  assert.equal(await read("/docs/hits"), "BETA\n");
  assert.equal((await drive.stat("/docs/b.txt")).version, before);
  assert.deepEqual(await names("/docs"), ["a.md", "a.md.bak", "b.txt", "b.txt.bak", "hits", "sub"]);
  await out("cd sub; sed -i 1d ../a.md; sed -i '1i\\top' /g/docs/a.md");
  assert.equal(await read("/docs/a.md"), "top\nBETA\ngamma\n");
  assert.equal((await sh("sed -i 's/(/' a.md")).exitCode, 1);
  assert.equal(await read("/docs/a.md"), "top\nBETA\ngamma\n");
  assert.deepEqual(await drive.trash_list(), []);
});

test("sed: e 는 외부 셸이 아니라 해석기로 돈다", async () => {
  const { out, sh } = setup();
  assert.equal(await out("sed '1e cat b.txt | head -1' a.md"), "가나다\nalpha\nbeta\ngamma\n");
  assert.equal(await out("sed -n '2{s/.*/basename x\\/&/e;p}' a.md"), "beta\n");
  const outside = await sh("sed '1e uname' a.md");
  assert.deepEqual([outside.out, outside.stderr], ["alpha\nbeta\ngamma\n", "uname: command not found\n"]);
});

test("끝나지 않는 스크립트는 끊고 파일을 바꾸지 않는다", async () => {
  const { registry, sh, read } = setup();
  registry.register({
    names: { posix: ["sed-short"] },
    raw: true,
    run: (call) => runGnu(call, "sed", ["sed", ...call.argv], { timeLimitMs: 200 }),
  });
  const result = await sh("sed-short -i 's/a/b/;:x;bx' a.md");
  assert.deepEqual([result.exitCode, result.stderr], [1, "sed-short: stopped after 0.2 seconds; no files were changed\n"]);
  assert.equal(await read("/docs/a.md"), "alpha\nbeta\ngamma\n");
});

test("patch", async () => {
  const { out, sh, read, names, drive } = setup();
  assert.equal(await out("patch -p1", "posix", DIFF), "patching file a.md\n");
  assert.equal(await read("/docs/a.md"), "alpha\nBETA\ngamma\n");
  await out("cat > /g/d.diff", "posix", DIFF);
  await out("patch -R a.md ../d.diff; patch -d /g/docs -p1 -i ../d.diff; patch -R -p1 < ../d.diff");
  assert.equal(await read("/docs/a.md"), "alpha\nbeta\ngamma\n");

  // 새 폴더에 새 파일, 다시 지우면 휴지통으로 가고 빈 폴더도 지운다.
  const added = "--- /dev/null\n+++ b/new/deep/f.txt\n@@ -0,0 +1 @@\n+hi\n";
  await out("patch -p1", "posix", added);
  assert.equal(await read("/docs/new/deep/f.txt"), "hi\n");
  await out("patch -R -p1", "posix", added);
  assert.deepEqual(await names("/docs"), ["a.md", "b.txt", "sub"]);
  assert.ok((await drive.trash_list()).some((t) => t.name === "f.txt"));

  // 이름 바꾸기는 같은 파일로 남는다.
  const { id } = await drive.stat("/docs/b.txt");
  await out("patch -p1", "posix", "diff --git a/b.txt b/k.txt\nsimilarity index 100%\nrename from b.txt\nrename to k.txt\n");
  assert.equal((await drive.stat("/docs/k.txt")).id, id);

  const failed = await sh("sed -i s/beta/zzz/ a.md; patch -p1", "posix", DIFF);
  assert.equal(failed.exitCode, 1);
  assert.match(failed.out, /1 out of 1 hunk FAILED -- saving rejects to file a\.md\.rej/);
  assert.equal(await read("/docs/a.md"), "alpha\nzzz\ngamma\n");
  assert.match(await read("/docs/a.md.rej"), /\+BETA/);
});

test("제자리 수정은 조건부 쓰기다", async () => {
  for (const command of ["sed -i s/beta/mine/ a.md", "patch -p1", "sort -r a.md -o a.md"]) {
    const { sh, drive, read } = setup();
    const original = drive.read.bind(drive);
    let changed = false;
    // 읽은 직후에 남이 바꾼다.
    drive.read = async (path, offset, length) => {
      const data = await original(path, offset, length);
      if (!changed) {
        changed = true;
        await drive.write(path, new TextEncoder().encode("theirs\n"));
      }
      return data;
    };
    const result = await sh(command, "posix", DIFF);
    assert.equal(result.exitCode, 0, command);
    assert.deepEqual(result.conflicts, [{ path: "G:/docs/a.md", copyPath: "G:/docs/a (1).md" }], command);
    drive.read = original;
    assert.equal(await read("/docs/a.md"), "theirs\n", command);
  }
});

test("Where-Object, Select-Object, Sort-Object", async () => {
  const { out, sh, names } = setup();
  const ps = (command: string) => out(command, "powershell");
  const name = (rows: string) => `Name\n----\n${rows}`;
  assert.equal(await ps("gci -r | where { $_.Length -gt 1KB } | select Name"), name("c.md\n"));
  assert.equal(await ps("gci | ? Name -like *.md | select Name"), name("a.md\n"));
  assert.equal(await ps("gci | where PSIsContainer | select -ExpandProperty Name"), "sub\n");
  assert.equal(await ps("gci | where { -not $_.PSIsContainer -and $_.Name -notmatch '^A' } | select Name"), name("b.txt\n"));
  assert.equal(await ps("gci | where Name -in a.md, B.TXT | sort Name -Descending | select Name"), name("b.txt\na.md\n"));
  assert.equal(await ps("$n = 'A.md'; gci | where { \"$($_.Name)\" -ceq $n -or $_.Extension -in '.txt','.log' } | select Name"), name("b.txt\n"));
  assert.equal(await ps("gci | where { $_.LastWriteTime -gt (Get-Date).AddDays(-1) } | measure | select -exp Count"), "3\n");
  assert.equal(
    await ps("gci -r -File | sort Length | select Name, @{N='KB';E={[math]::Round($_.Length / 1KB, 1)}} -Last 1"),
    "Name  KB\n----  --\nc.md 2.9\n",
  );
  assert.equal(await ps("gci -r -File | sort @{E='Length';Descending=$true}, Name | select -Skip 1 -First 1 | select Name"), name("a.md\n"));
  // 숫자는 파이프를 지나도 숫자다.
  assert.equal(await ps("gci -r -File | select -exp Length | sort -Descending"), "3000\n17\n17\n");
  assert.equal(await ps("gc a.md | where { $_ -like '*a' -and $_.Length -eq 5 } | sort -Descending | select -First 1"), "gamma\n");
  assert.equal(await ps("Write-Output b a B | sort -Unique; Write-Output b a b | select -Unique"), "a\nb\nb\na\n");
  // 걸러진 객체는 그대로 다음 명령으로 간다.
  await ps("gci | where Extension -eq .txt | Remove-Item");
  assert.deepEqual(await names("/docs"), ["a.md", "sub"]);

  for (const bad of ["gci | where { $_.Name -eq }", "gci | where { rm a.md }", "gci | where Name -bogus 1", "gci | select -exp Nope", "gci | where"]) {
    const result = await sh(bad, "powershell");
    assert.deepEqual([result.exitCode, result.out], [1, ""], bad);
    assert.match(result.stderr, /^(Where|Select)-Object: /, bad);
  }
});
