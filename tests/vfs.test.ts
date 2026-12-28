import assert from "node:assert/strict";
import { test } from "node:test";

import { MemoryAdapter } from "../src/adapters/memory/index.js";
import { errorText, isVfsError, VfsError, type Errno } from "../src/vfs/errors.js";
import { copyName, findByName, quoteForCmd } from "../src/vfs/names.js";
import type { FileSystemOps } from "../src/vfs/ops.js";
import { formatPath, mountPath, resolvePath, type ResolveContext } from "../src/vfs/path.js";

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array) => new TextDecoder().decode(data);
const fails = (code: Errno) => (error: unknown) => isVfsError(error, code);
const show = (input: string, context?: ResolveContext) => formatPath(resolvePath(input, context));

test("경로 다섯 꼴은 같은 경로이고 정본은 G:/ 다", () => {
  for (const input of [
    "G:\\프로젝트\\cloud-fs",
    "G:/프로젝트/cloud-fs",
    "g:/프로젝트//./cloud-fs",
    "/g/프로젝트/cloud-fs",
    "/mnt/g/프로젝트/cloud-fs",
    "cfs://G/프로젝트/cloud-fs",
  ]) {
    for (const dialect of ["posix", "cmd", "powershell"] as const) {
      assert.equal(show(input, { dialect }), "G:/프로젝트/cloud-fs", `${dialect} ${input}`);
    }
  }
  assert.equal(formatPath(resolvePath("/g/a/b"), "cmd"), "G:\\a\\b");
  assert.equal(mountPath(resolvePath("G:/a/b")), "/a/b");
  assert.equal(mountPath(resolvePath("G:/")), "/");
  assert.equal(resolvePath("G:/a/").trailingSlash, true);
});

test("워크스페이스 URI 와 이름 드라이브", () => {
  const path = resolvePath("cfs://proofer/G/a");
  assert.deepEqual([path.workspace, path.drive, path.segments], ["proofer", "G", ["a"]]);
  assert.equal(formatPath(path, "cmd"), "cfs://proofer/G/a");
  // 상대 경로는 cwd 의 워크스페이스를 물려받는다
  assert.equal(show("b", { cwd: path }), "cfs://proofer/G/a/b");
  assert.equal(show("cfs://proofer/team:/a"), "cfs://proofer/team/a");
  assert.equal(show("cfs://team:/a"), "team:/a");
  assert.equal(show("team:\\a", { dialect: "powershell" }), "team:/a");
  assert.equal(show("/team/a"), "team:/a");
  assert.equal(show("회의: 정리.md", { cwd: resolvePath("G:/") }), "G:/회의: 정리.md");
});

test("가상 루트, ~, 상대 경로", () => {
  const cwd = resolvePath("G:/a/b");
  const home = resolvePath("H:/home");
  assert.equal(resolvePath("/").drive, null);
  assert.equal(show("cfs://"), "/");
  assert.equal(show("c/d", { cwd }), "G:/a/b/c/d");
  assert.equal(show("../c", { cwd }), "G:/a/c");
  assert.equal(show("../../..", { cwd }), "/");
  assert.equal(show("h/x", { cwd: resolvePath("/") }), "H:/x");
  assert.equal(show("/g/../h"), "H:/");
  assert.equal(show("G:/../.."), "G:/");
  assert.equal(show("..\\..\\..\\x", { cwd, dialect: "cmd" }), "G:/x");
  assert.equal(show("\\x", { cwd, dialect: "cmd" }), "G:/x");
  assert.equal(show("G:c", { cwd, dialect: "cmd" }), "G:/a/b/c");
  assert.equal(show("H:c", { cwd, driveCwd: () => ["d"] }), "H:/d/c");
  assert.equal(show("H:", { cwd }), "H:/");
  assert.equal(show("~", { home }), "H:/home");
  assert.equal(show("~/x", { home, cwd }), "H:/home/x");
  // posix 에서 상대 경로의 역슬래시는 이름의 일부다
  assert.deepEqual(resolvePath("a\\b", { cwd }).segments, ["a", "b", "a\\b"]);
  assert.throws(() => resolvePath("~"), fails("ENOENT"));
  assert.throws(() => resolvePath(""), fails("ENOENT"));
});

test("이름 규칙: NFC, 대소문자, EAMBIGUOUS, 이름~id8", () => {
  const entries = [
    { name: "한글.md".normalize("NFD"), id: "nfd000001" },
    { name: "Readme", id: "upper00001" },
    { name: "readme", id: "lower00001" },
    { name: "dup", id: "AAAAAAAA-1" },
    { name: "dup", id: "BBBBBBBB-2" },
    { name: "lit~12345678", id: "literal001" },
  ];
  const find = (name: string) => findByName(entries, name, name)?.id;
  assert.equal(find("한글.md"), "nfd000001");
  assert.equal(find("Readme"), "upper00001");
  assert.equal(find("readme"), "lower00001");
  assert.throws(() => find("README"), fails("EAMBIGUOUS"));
  assert.throws(
    () => find("dup"),
    (e: unknown) => isVfsError(e, "EAMBIGUOUS") && e.candidates?.length === 2,
  );
  assert.equal(find("dup~BBBBBBBB"), "BBBBBBBB-2");
  assert.equal(find("DUP~AAAAAAAA"), "AAAAAAAA-1");
  assert.equal(find("dup~CCCCCCCC"), undefined);
  assert.equal(find("lit~12345678"), "literal001");
  assert.equal(resolvePath("G:/" + "한글".normalize("NFD")).segments[0], "한글");

  assert.equal(copyName("보고서.md", []), "보고서 (1).md");
  assert.equal(copyName("보고서.md", [{ name: "보고서 (1).MD", id: "1" }]), "보고서 (2).md");
  assert.equal(copyName(".env", []), ".env (1)");
  assert.equal(quoteForCmd("a?b"), '"a?b"');
  assert.equal(quoteForCmd("NUL.txt"), '"NUL.txt"');
  assert.equal(quoteForCmd("console"), "console");
});

test("방언별 에러 문구", () => {
  const error = new VfsError("ENOENT", "G:/a/없음");
  assert.deepEqual(errorText(error, "posix", { command: "cat" }), {
    stderr: "cat: G:/a/없음: No such file or directory\n",
    exitCode: 1,
  });
  assert.equal(errorText(error, "cmd").stderr, "The system cannot find the file specified.\n");
  assert.equal(
    errorText(error, "powershell", { command: "Get-Content" }).stderr,
    "Get-Content: Cannot find path 'G:\\a\\없음' because it does not exist.\n",
  );
  const ambiguous = new VfsError("EAMBIGUOUS", "G:/dup", { candidates: [{ name: "dup", id: "AAAAAAAA-1" }] });
  for (const dialect of ["posix", "cmd", "powershell"] as const) {
    assert.match(errorText(ambiguous, dialect).stderr, /dup~AAAAAAAA {2}\(id AAAAAAAA-1\)/);
  }
  assert.match(errorText(new VfsError("EIO", "/", { detail: "HTTP 500 backendError" }), "cmd").stderr, /backendError/);
});

test("메모리 어댑터: 만들기, 읽기, 쓰기, 충돌 복사본", async () => {
  const drive = new MemoryAdapter();
  const fs: FileSystemOps = drive;
  await fs.mkdir("/docs");
  const made = await fs.create("/docs/a.md", bytes("하나"), true);
  await assert.rejects(fs.create("/docs/a.md", undefined, true), fails("EEXIST"));
  await assert.rejects(fs.create("/docs/A.MD", undefined, true), fails("EEXIST"));
  await assert.rejects(fs.mkdir("/DOCS"), fails("EEXIST"));
  assert.equal(text(await fs.read("/DOCS/A.md")), "하나");
  assert.equal(text(await fs.read("/docs/a.md", 3, 3)), "나");
  await fs.create("/docs/a.md", undefined, false);
  assert.equal((await fs.stat("/docs/a.md")).version, made.version);

  const first = await fs.write("/docs/a.md", bytes("둘"), made.version);
  assert.equal(first.conflict, undefined);
  const second = await fs.write("/docs/a.md", bytes("셋"), made.version);
  assert.deepEqual(second.conflict, { path: "/docs/a.md", copyPath: "/docs/a (1).md" });
  assert.equal(text(await fs.read("/docs/a.md")), "둘");
  assert.equal(text(await fs.read("/docs/a (1).md")), "셋");
  // 판을 안 주면 충돌로 보지 않는다
  assert.equal((await fs.write("/docs/a.md", bytes("넷"))).conflict, undefined);
  assert.equal((await fs.readdir("/docs")).length, 2);
  assert.equal((await drive.versions("/docs/a.md")).length, 3);

  await assert.rejects(fs.read("/docs"), fails("EISDIR"));
  await assert.rejects(fs.write("/docs", bytes("")), fails("EISDIR"));
  await assert.rejects(fs.write("/", bytes("")), fails("EISDIR"));
  await assert.rejects(fs.stat("/docs/a.md/x"), fails("ENOTDIR"));
  await assert.rejects(fs.stat("/none"), fails("ENOENT"));
  await assert.rejects(fs.write("/none/a", bytes("")), fails("ENOENT"));
});

test("메모리 어댑터: 이동, 삭제는 휴지통, 복원", async () => {
  const fs = new MemoryAdapter();
  await fs.mkdir("/d");
  await fs.create("/d/a", bytes("a"), true);
  await fs.create("/d/b", bytes("b"), true);

  await assert.rejects(fs.rename("/d/a", "/d/b"), fails("EEXIST"));
  await assert.rejects(fs.rename("/d", "/d/sub"), fails("EINVAL"));
  await fs.rename("/d/a", "/d/A");
  assert.equal((await fs.stat("/d/a")).name, "A");
  await fs.rename("/d/A", "/d/b", true);
  assert.equal(text(await fs.read("/d/b")), "a");

  await assert.rejects(fs.rmdir("/d"), fails("ENOTEMPTY"));
  await assert.rejects(fs.unlink("/d"), fails("EISDIR"));
  await assert.rejects(fs.rmdir("/d/b"), fails("ENOTDIR"));
  await assert.rejects(fs.rmdir("/"), fails("EPERM"));
  await fs.unlink("/d/b");
  await fs.rmdir("/d");

  const trash = await fs.trash_list();
  assert.deepEqual(
    trash.map((t) => t.originalPath),
    ["/d/b", "/d/b", "/d"],
  );
  await assert.rejects(fs.restore(trash[1]!.id), fails("ENOENT"));
  await fs.restore(trash[2]!.id);
  await fs.restore(trash[1]!.id);
  await assert.rejects(fs.restore(trash[0]!.id), fails("EEXIST"));
  assert.equal(text(await fs.read("/d/b")), "a");
});

test("메모리 어댑터: 같은 이름, 네이티브 문서, 링크, 선택 연산", async () => {
  const fs = new MemoryAdapter({ totalBytes: 100 });
  fs.seed("/d/dup", { id: "AAAAAAAA-1", data: "1" });
  fs.seed("/d/dup", { id: "BBBBBBBB-2", data: "2" });
  fs.seed("/d/doc", { kind: "native", data: "# 문서" });
  fs.seed("/d/locked", { data: "x", readOnly: true });

  await assert.rejects(fs.read("/d/dup"), fails("EAMBIGUOUS"));
  assert.equal(text(await fs.read("/d/dup~BBBBBBBB")), "2");
  await fs.create("/d/src", bytes("s"), true);
  await fs.rename("/d/src", "/d/dup~BBBBBBBB", true);
  assert.equal(text(await fs.read("/d/dup~" + (await fs.readdir("/d")).at(-1)!.id.slice(0, 8))), "s");

  await assert.rejects(fs.write("/d/doc", bytes("")), fails("EROFS"));
  await assert.rejects(fs.write("/d/locked", bytes("")), fails("EACCES"));
  assert.equal(text(await fs.export("/d/doc", "md")), "# 문서");

  const { cursor } = await fs.changes();
  await fs.copy("/d/locked", "/d/copy");
  await assert.rejects(fs.copy("/d/locked", "/d/copy"), fails("EEXIST"));
  assert.deepEqual(
    (await fs.changes(cursor)).changes.map((c) => c.path),
    ["/d/copy"],
  );

  await fs.symlink("/d", "/link");
  assert.equal((await fs.stat("/link")).kind, "symlink");
  assert.equal(await fs.readlink("/link"), "/d");
  assert.equal(text(await fs.read("/link/copy")), "x");

  await fs.utimens("/d/copy", "2026-01-02T03:04:05Z");
  assert.equal((await fs.stat("/d/copy")).mtime, "2026-01-02T03:04:05.000Z");
  assert.deepEqual(
    (await fs.search("/", "문서")).map((h) => h.path),
    ["/d/doc"],
  );
  assert.equal((await fs.quota()).total, 100);
  await assert.rejects(fs.create("/big", new Uint8Array(101), true), fails("EQUOTA"));
});
