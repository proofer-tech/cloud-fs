import assert from "node:assert/strict";
import { test } from "node:test";

import { MemoryAdapter } from "../src/adapters/memory/index.js";
import { createRegistry } from "../src/commands/index.js";
import { exec, type ExecOptions } from "../src/shell/exec.js";
import { staticMounts } from "../src/shell/fs.js";
import { presentOutput } from "../src/shell/present.js";
import { VfsError, type Dialect } from "../src/vfs/errors.js";
import { formatPath, resolvePath } from "../src/vfs/path.js";

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array) => new TextDecoder().decode(data);

function setup() {
  const drive = new MemoryAdapter();
  drive.seed("/docs/a.md", { data: "alpha\nbeta\ngamma\n" });
  drive.seed("/docs/sub/b.txt", { data: "Beta 2\n" });
  drive.seed("/docs/.hidden", { data: "" });
  drive.seed("/한글 폴더/보고서.md", { data: "내용\n" });
  const registry = createRegistry();
  const options: ExecOptions = {
    mounts: staticMounts({ G: drive }),
    registry,
    cwd: resolvePath("G:/"),
    home: resolvePath("G:/docs"),
  };
  const sh = async (command: string, shell: Dialect = "posix") => {
    const result = await exec(command, options, shell);
    return { ...result, out: text(result.stdout) };
  };
  const out = async (command: string, shell: Dialect = "posix") => {
    const result = await sh(command, shell);
    assert.deepEqual([result.stderr, result.exitCode], ["", 0], command);
    return result.out;
  };
  return { drive, sh, out, options };
}

test("위치: pwd, cd, Set-Location", async () => {
  const { out, sh } = setup();
  assert.equal(await out("pwd; cd docs/sub; pwd; cd -; cd; pwd"), "G:/\nG:/docs/sub\nG:/\nG:/docs\n");
  assert.equal(await out("cd docs && cd && cd .. & cd", "cmd"), "G:\\docs\nG:\\\n");
  assert.equal(await out("cd 한글 폴더 && cd", "cmd"), "G:\\한글 폴더\n");
  assert.equal(await out("Set-Location docs; Get-Location", "powershell"), "Path\n----\nG:\\docs\n");
  assert.deepEqual(JSON.parse(await out("pwd --json")), { cwd: "G:/" });
  const bad = await sh("cd docs/a.md");
  assert.deepEqual([bad.exitCode, bad.stderr], [1, "cd: docs/a.md: Not a directory\n"]);
  assert.equal(formatPath((await sh("cd nope")).cwd), "G:/");
});

test("목록과 트리", async () => {
  const { out, sh } = setup();
  assert.equal(await out("ls docs"), "a.md\nsub\n");
  assert.equal(await out("ls -a docs"), ".\n..\n.hidden\na.md\nsub\n");
  assert.equal(await out("ls -R --color=auto docs"), "docs:\na.md\nsub\n\ndocs/sub:\nb.txt\n");
  assert.match(await out("ls -l docs/a.md"), /^-rw-r--r-- 1 cfs cfs 17 \w{3} [ \d]\d \d\d:\d\d docs\/a\.md\n$/);
  assert.equal(await out("tree docs"), "docs\n├── a.md\n└── sub\n    └── b.txt\n\n2 directories, 2 files\n");
  assert.match(await out("dir docs", "cmd"), /Directory of G:\\docs\n\n.*\.hidden\n.* 17 a\.md\n.*<DIR> +sub\n +2 File\(s\) +17 bytes\n/s);
  assert.equal(await out("dir /s /b docs\\*.txt", "cmd"), "G:\\docs\\sub\\b.txt\n");
  assert.equal(await out("tree /f docs", "cmd"), "Folder PATH listing\nG:\\docs\n├───.hidden\n├───a.md\n└───sub\n    └───b.txt\n");
  assert.equal(await out("gci -Recurse -Name docs", "powershell"), ".hidden\na.md\nsub\nsub\\b.txt\n");
  assert.equal(await out("gci docs -Recurse *.txt -Name", "powershell"), "sub\\b.txt\n");

  const listed = JSON.parse(await out("ls --json docs")) as { path: string; kind: string }[];
  assert.deepEqual(listed.map((e) => [e.path, e.kind]), [["G:/docs/a.md", "file"], ["G:/docs/sub", "dir"]]);
  assert.equal(JSON.parse(await out("tree --json docs"))[0].contents[1].contents[0].name, "b.txt");
  assert.equal(JSON.parse(await out("dir /b --json docs", "cmd")).length, 3);
  assert.equal(JSON.parse(await out("Get-ChildItem docs -Json", "powershell")).length, 3);

  const missing = await sh("ls nope");
  assert.deepEqual([missing.out, missing.stderr, missing.exitCode], ["", "ls: nope: No such file or directory\n", 2]);
  assert.equal((await sh("dir nope", "cmd")).exitCode, 1);
  assert.equal((await sh("dir docs\\*.zip", "cmd")).stderr, "File Not Found\n");
  assert.equal((await sh("gci nope", "powershell")).exitCode, 1);
});

test("찾기: find 와 -exec 는 해석기로 돈다", async () => {
  const { out, sh, drive } = setup();
  assert.equal(await out("find docs -name '*.md'"), "docs/a.md\n");
  // 뒤 명령은 cloud-fs 의 cat, wc 다. 출력 순서가 -print 와 맞는다.
  assert.equal(await out("find docs -name '*.md' -print -exec head -1 {} \\; -print"), "docs/a.md\nalpha\ndocs/a.md\n");
  assert.equal(await out("find docs -type f -name '?.*' -exec wc -l {} +"), " 3 docs/a.md\n 1 docs/sub/b.txt\n 4 total\n");
  assert.equal(await out("find 한글* -type f -exec cat '{}' ';'"), "내용\n");
  assert.equal(await out("find . -name a.md -exec grep -q alpha {} ';' -print"), "./docs/a.md\n");
  assert.equal(await out("find G:/docs/sub"), "G:/docs/sub\nG:/docs/sub/b.txt\n");

  await drive.create("/docs/sub/bin", new Uint8Array([0, 255, 200, 10]), true);
  assert.deepEqual((await sh("find docs/sub -name bin -exec cat {} \\;")).stdout, new Uint8Array([0, 255, 200, 10]));

  const found = JSON.parse(await out("find docs --json -name '*.md' -o -name '*.txt'")) as { path: string }[];
  assert.deepEqual(found.map((e) => e.path), ["G:/docs/a.md", "G:/docs/sub/b.txt"]);
  assert.match((await sh("find nope")).stderr, /find: nope: No such file or directory/);
  assert.equal((await sh("find docs -bogus")).exitCode, 1);
  assert.equal((await sh("find docs -exec nosuch {} \\;")).exitCode, 127);

  // -delete 는 휴지통으로 간다.
  await out("find docs/sub -name b.txt -delete");
  assert.deepEqual((await drive.trash_list()).map((t) => t.name), ["b.txt"]);

  assert.equal(await out("locate a.md; whereis 보고서"), "G:/docs/a.md\n보고서: G:/한글 폴더/보고서.md\n");
  assert.equal(await out("where /r docs *.md", "cmd"), "G:\\docs\\a.md\n");
  assert.equal(await out('forfiles /p docs /s /m *.md /c "cmd /c echo @file @fsize"', "cmd"), "\n\"a.md\" 17\n");
});

test("바로가기, 가상 루트", async () => {
  const { out, drive } = setup();
  await drive.symlink("/docs/sub", "/link");
  assert.equal(await out("find link"), "link\n");
  assert.equal(await out("find link/ -name b.txt"), "link/b.txt\n");
  assert.equal(await out("realpath link/b.txt; readlink link; cat link/b.txt"), "G:/docs/sub/b.txt\nG:/docs/sub\nBeta 2\n");
  assert.equal(await out("ls /; find / -maxdepth 1"), "g\n/\n/g\n");
});

test("메타데이터, 경로 조각, 존재 확인", async () => {
  const { out, sh } = setup();
  assert.equal(await out("stat -c '%n %s %F %a' docs/a.md docs"), "docs/a.md 17 regular file 644\ndocs 0 directory 755\n");
  assert.match(await out("stat docs/a.md"), /Size: 17\tregular file\n/);
  assert.equal(JSON.parse(await out("stat --json docs/a.md"))[0].size, 17);
  assert.equal(await out("realpath docs/sub/../a.md docs/new"), "G:/docs/a.md\nG:/docs/new\n");
  assert.equal((await sh("realpath -e docs/new")).exitCode, 1);
  assert.equal(await out("basename /g/docs/a.md .md; basename G:/; dirname a/b/c /x plain"), "a\nG:\na/b\n/\n.\n");
  assert.equal(await out("test -e docs && echo 1; [ -d docs/a.md ] || echo 2; [ -f docs/a.md -a ! -s docs/.hidden ] && echo 3"), "1\n2\n3\n");
  assert.equal((await sh("[ -e docs")).exitCode, 2);
  assert.equal(await out("if exist docs\\a.md echo yes", "cmd"), "yes\n");
  assert.equal(await out("if not exist docs\\*.zip echo none", "cmd"), "none\n");
  assert.equal(await out("Test-Path docs, nope; Test-Path docs -PathType Leaf", "powershell"), "True\nFalse\nFalse\n");
  assert.equal(await out("Split-Path G:\\a\\b.txt; Split-Path -Leaf G:\\a\\b.txt; Join-Path G:\\a b", "powershell"), "G:\\a\nb.txt\nG:\\a\\b\n");
  assert.equal(await out("Resolve-Path docs\\a.md", "powershell"), "Path\n----\nG:\\docs\\a.md\n");
  assert.match(await out("Get-Item docs\\a.md", "powershell"), /a\.md\n$/);
});

test("읽기: cat, head, tail, wc", async () => {
  const { out, sh, drive } = setup();
  assert.equal(await out("cat -n docs/a.md"), "     1\talpha\n     2\tbeta\n     3\tgamma\n");
  assert.equal(await out("tac docs/a.md"), "gamma\nbeta\nalpha\n");
  assert.equal(await out("head -1 docs/a.md; head -n -2 docs/a.md; head -c 3 docs/a.md"), "alpha\nalpha\nalp");
  assert.equal(await out("tail -n 1 docs/a.md; tail -n +3 docs/a.md; tail -c 6 docs/a.md; cat docs/a.md | tail -c +15"), "gamma\ngamma\ngamma\nma\n");
  assert.equal(await out("wc docs/a.md docs/sub/b.txt"), " 3  3 17 docs/a.md\n 1  2  7 docs/sub/b.txt\n 4  5 24 total\n");
  assert.equal(await out("cat docs/a.md | wc -l"), "3\n");
  assert.equal(await out("type docs\\a.md & more +2 docs\\a.md", "cmd"), "alpha\nbeta\ngamma\ngamma\n");
  assert.equal(await out("gc docs\\a.md -TotalCount 1; cat -Tail 1 docs\\a.md", "powershell"), "alpha\ngamma\n");
  assert.match(await out("gc docs\\a.md | Measure-Object -Line -Word", "powershell"), /3 +3\n$/);
  assert.match(await out("gci docs | Measure-Object -Property Length -Sum", "powershell"), /3 +17 Length\n$/);

  const partial = await sh("cat docs/a.md nope docs/sub/b.txt");
  assert.deepEqual([partial.out, partial.exitCode], ["alpha\nbeta\ngamma\nBeta 2\n", 1]);
  assert.match(partial.stderr, /cat: nope: No such file or directory/);

  const data = new Uint8Array([0, 1, 2, 255]);
  await drive.create("/bin", data, true);
  assert.deepEqual((await sh("cat bin")).stdout, data);
});

test("내용 찾기: grep, findstr, find, Select-String", async () => {
  const { out, sh } = setup();
  assert.equal(await out("grep -rin beta docs"), "docs/a.md:2:beta\ndocs/sub/b.txt:1:Beta 2\n");
  assert.equal(await out("grep '\\(al\\|ga\\)' docs/a.md; grep -E '^(be)+ta$' docs/a.md"), "alpha\ngamma\nbeta\n");
  assert.equal(await out("grep -c a docs/a.md; grep -o 'a.' docs/a.md; grep -A1 alpha docs/a.md"), "3\nal\nam\nalpha\nbeta\n");
  assert.equal(await out("grep -l --include='*.txt' -r Beta ."), "./docs/sub/b.txt\n");
  assert.equal(await out("cat docs/a.md | grep -v '[[:space:]]' | grep -x beta"), "beta\n");
  assert.equal((await sh("grep zzz docs/a.md")).exitCode, 1);
  assert.equal((await sh("grep a nope")).exitCode, 2);
  assert.equal((await sh("grep a docs")).stderr, "grep: docs: Is a directory\n");
  assert.equal(await out('findstr /s /i /n "beta zzz" docs\\*.*', "cmd"), "G:\\docs\\a.md:2:beta\nG:\\docs\\sub\\b.txt:1:Beta 2\n");
  assert.equal(await out('find /c /v "" docs\\a.md', "cmd"), "\n---------- DOCS\\A.MD: 3\n");
  assert.equal(await out("gci docs -r -File | sls beta", "powershell"), "G:\\docs\\a.md:2:beta\nG:\\docs\\sub\\b.txt:1:Beta 2\n");
  assert.equal(await out("sls -Pattern ALPHA -Path docs\\a.md -Quiet", "powershell"), "True\n");
});

test("해시", async () => {
  const { out } = setup();
  const md5 = "6c7831c26f0d0a5f807006854aa682f4";
  assert.equal(await out("md5sum docs/a.md; cat docs/a.md | md5sum"), `${md5}  docs/a.md\n${md5}  -\n`);
  assert.equal(await out("sha1sum docs/a.md"), "6cb493e15e2b527941e27b5a45c1d001a2ab31d7  docs/a.md\n");
  assert.equal(await out("sha256sum docs/a.md | sha256sum -c"), "docs/a.md: OK\n");
  assert.equal(await out("cksum docs/a.md"), "1253032073 17 docs/a.md\n");
  assert.match(await out("certutil -hashfile docs\\a.md MD5", "cmd"), new RegExp(`\n${md5}\n`));
  assert.match(await out("Get-FileHash docs\\a.md -Algorithm MD5", "powershell"), new RegExp(md5.toUpperCase()));
});

test("읽지 못한 것을 빈 결과로 감추지 않는다", async () => {
  const { sh, drive } = setup();
  const readdir = drive.readdir.bind(drive);
  drive.readdir = async (path) => {
    if (path === "/docs/sub") throw new VfsError("EIO", path, { detail: "service failed" });
    return readdir(path);
  };
  const commands: [string, Dialect][] = [
    ["ls -R docs", "posix"],
    ["tree docs", "posix"],
    ["find docs", "posix"],
    ["grep -r beta docs", "posix"],
    ["locate b.txt", "posix"],
    ["dir /s docs", "cmd"],
    ["findstr /s beta docs\\*", "cmd"],
    ["gci -r docs", "powershell"],
  ];
  for (const [command, shell] of commands) {
    const result = await sh(command, shell);
    assert.notEqual(result.exitCode, 0, command);
    assert.match(result.stderr, /service failed/, command);
  }
});

test("바이너리는 base64, 큰 출력은 잘라서 다음 범위를 알린다", () => {
  const binary = presentOutput(new Uint8Array([0, 255, 10]));
  assert.deepEqual([binary.encoding, binary.stdout, binary.nextOffset], ["base64", "AP8K", undefined]);

  const data = bytes("가나다라");
  const first = presentOutput(data, { limit: 7 });
  assert.deepEqual([first.stdout, first.encoding, first.nextOffset, first.size], ["가나", "utf-8", 6, 12]);
  assert.equal(first.note, "cfs: output truncated: bytes 0-5 of 12; continue with offset=6\n");
  const second = presentOutput(data, { limit: 7, offset: first.nextOffset });
  assert.deepEqual([second.stdout, second.nextOffset], ["다라", undefined]);
});

test("cmd: 괄호 블록과 if else", async () => {
  const { out: run, sh } = setup();
  const out = (command: string) => run(command, "cmd");
  const cmd = (command: string) => sh(command, "cmd");
  assert.equal(await out("if not exist nope (echo no) else (echo yes)"), "no\n");
  assert.equal(await out("if exist nope (echo no) else (echo yes)"), "yes\n");
  assert.equal(await out("if a==b (echo x) else if a==a (echo y) else (echo z)"), "y\n");
  assert.equal(await out("if a==b echo x & echo y"), "");
  assert.equal(await out("if a==b (echo x) & echo y"), "y\n");
  assert.equal(await out("(echo a\necho b)"), "a\nb\n");
  assert.equal(await out("if 1==1 (\n  echo a\n  if 1==2 (echo b) else (echo c)\n) else (\n  echo d\n)"), "a\nc\n");
  assert.equal(await out("if 1==1 (echo ^(x^)) else (echo n)"), "(x)\n");
  assert.equal(await out('if "a)"=="a)" (echo "q)")'), '"q)"\n');
  assert.equal(await out("echo (kept)"), "(kept)\n");
  assert.equal(await out("(for %I in (a b) do @echo %I)& echo end"), "a\nb\nend\n");
  assert.equal(await out("for %I in (a b) do (if %I==a (echo first) else (echo %I))"), "first\nb\n");
  for (const bad of ["(echo a", "()", "(echo a) b", "if 1==1 (echo a) else"]) {
    const result = await cmd(bad);
    assert.equal(result.exitCode, 1, bad);
    assert.equal(result.out, "", bad);
  }
});

test("cmd echo: 명령줄의 공백을 그대로 낸다", async () => {
  const { out } = setup();
  for (const [command, expected] of [
    ["echo a   b", "a   b\n"],
    ["echo hi>f && type f", "hi \n"],
    ["echo hi>g && echo there>>g& type g", "hi \nthere\n"],
    ["echo a >h b& type h", "a  b\n"],
    ["echo hi 2>nul", "hi \n"],
    ["(echo a ) & echo b  & echo c", "a \nb  \nc\n"],
    ["if 1==1 echo %NOPE%   b", "%NOPE%   b\n"],
    ["for %I in (\"x  y\") do @echo %~I  z", "x  y  z\n"],
    ["echo    ", "ECHO is on.\n"],
  ] as const) {
    assert.equal(await out(command, "cmd"), expected, command);
  }
});
