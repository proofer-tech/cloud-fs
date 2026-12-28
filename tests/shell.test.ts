import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { MemoryAdapter } from "../src/adapters/memory/index.js";
import { exec, type ExecOptions } from "../src/shell/exec.js";
import { staticMounts } from "../src/shell/fs.js";
import { concat } from "../src/shell/io.js";
import { CommandRegistry, parseOptions, type Invocation } from "../src/shell/registry.js";
import { formatPath, resolvePath } from "../src/vfs/path.js";

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array) => new TextDecoder().decode(data);

/** 시험용 명령. 실제 명령 구현은 뒤 티켓이 맡는다. */
function testRegistry(): CommandRegistry {
  const registry = new CommandRegistry();
  registry.register({
    names: { posix: ["echo"], cmd: ["echo"], powershell: ["Write-Output", "echo"] },
    raw: true,
    run: async (call) => (call.stdout.write(`${call.args.join(" ")}\n`), 0),
  });
  // 인자 하나를 `[ ]` 로 감싸 확장 결과를 그대로 본다.
  registry.register({
    names: { posix: ["args"] },
    raw: true,
    run: async (call) => (call.stdout.write(call.args.map((a) => `[${a}]`).join("") + "\n"), 0),
  });
  registry.register({
    names: { posix: ["cat"], cmd: ["type"], powershell: ["Get-Content", "cat"] },
    run: async (call) => {
      if (call.args.length === 0) call.stdout.write(call.stdin.read());
      let status = 0;
      for (const arg of call.args) {
        try {
          call.stdout.write(await call.fs.read(call.resolve(arg)));
        } catch (error) {
          call.report(error, arg);
          status = 1;
        }
      }
      return status;
    },
  });
  registry.register({
    names: { posix: ["upper"] },
    run: async (call) => (call.stdout.write(text(call.stdin.read()).toUpperCase()), 0),
  });
  registry.register({ names: { posix: ["false"] }, run: async () => 1 });
  registry.register({ names: { posix: ["cd"] }, run: async (call) => ((call.state.cwd = call.resolve(call.args[0]!)), 0) });
  registry.register({
    names: { posix: ["rm"] },
    run: async (call) => {
      for (const arg of call.args) await call.fs.unlink(call.resolve(arg));
      return 0;
    },
  });
  registry.register({
    names: { posix: ["each"] },
    raw: true,
    run: async (call) => {
      for (const word of text(call.stdin.read()).split(/\s+/).filter(Boolean)) await call.run([...call.args, word]);
      return 0;
    },
  });
  return registry;
}

function setup(files: Record<string, string> = {}) {
  const drive = new MemoryAdapter();
  for (const [path, data] of Object.entries(files)) drive.seed(path, { data });
  const options: ExecOptions = {
    mounts: staticMounts({ G: drive }),
    registry: testRegistry(),
    cwd: resolvePath("G:/"),
    home: resolvePath("G:/home"),
  };
  const sh = async (command: string, extra: Partial<ExecOptions> = {}) => {
    const result = await exec(command, { ...options, ...extra });
    return { ...result, out: text(result.stdout) };
  };
  const content = async (path: string) => text(await drive.read(path));
  return { drive, sh, content, options };
}

test("파이프와 리다이렉트", async () => {
  const { sh, content } = setup({ "/a.txt": "abc\n" });
  assert.equal((await sh("cat a.txt | upper | cat")).out, "ABC\n");
  assert.equal((await sh("cat a.txt |\n upper")).out, "ABC\n");
  await sh("echo one > b.txt; echo two >> b.txt; echo three >>c.txt");
  assert.equal(await content("/b.txt"), "one\ntwo\n");
  assert.equal(await content("/c.txt"), "three\n");
  await sh("echo new > b.txt");
  assert.equal(await content("/b.txt"), "new\n");
  assert.equal((await sh("upper < a.txt")).out, "ABC\n");
  assert.equal((await sh("echo stdin | upper", { stdin: "x" })).out, "STDIN\n");
  assert.equal((await sh("upper; upper", { stdin: "x" })).out, "X");
  await sh("> empty.txt");
  assert.equal(await content("/empty.txt"), "");
});

test("stderr 리다이렉트와 2>&1 의 순서", async () => {
  const { sh, content } = setup({ "/a.txt": "abc\n" });
  const missing = "cat: nofile: No such file or directory\n";

  let result = await sh("cat nofile");
  assert.deepEqual([result.out, result.stderr, result.exitCode], ["", missing, 1]);
  result = await sh("cat a.txt nofile 2> err.txt");
  assert.deepEqual([result.out, result.stderr, result.exitCode], ["abc\n", "", 1]);
  assert.equal(await content("/err.txt"), missing);
  assert.equal((await sh("cat a.txt nofile 2>&1")).out, `abc\n${missing}`);
  assert.equal((await sh("cat nofile 2>&1 | upper")).out, missing.toUpperCase());

  await sh("cat a.txt nofile > all.txt 2>&1");
  assert.equal(await content("/all.txt"), `abc\n${missing}`);
  // 순서가 반대면 stderr 는 원래 stdout 으로 간다
  result = await sh("cat a.txt nofile 2>&1 > only.txt");
  assert.equal(result.out, missing);
  assert.equal(await content("/only.txt"), "abc\n");

  result = await sh("echo x >&2");
  assert.deepEqual([result.out, result.stderr], ["", "x\n"]);
  result = await sh("cat nofile 2>/dev/null; echo y >/dev/null; cat /dev/null");
  assert.deepEqual([result.out, result.stderr, result.exitCode], ["", "", 0]);
});

test("열 수 없는 리다이렉트는 명령을 돌리지 않는다", async () => {
  const { sh, content, drive } = setup({ "/keep.txt": "k" });
  let result = await sh("rm keep.txt > nodir/out");
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /No such file or directory/);
  assert.equal(await content("/keep.txt"), "k");
  drive.seed("/ro.txt", { data: "r", readOnly: true });
  result = await sh("rm keep.txt >> ro.txt");
  assert.equal(result.exitCode, 1);
  assert.equal(await content("/keep.txt"), "k");
  result = await sh("rm keep.txt < nofile");
  assert.equal(result.exitCode, 1);
  assert.equal(await content("/keep.txt"), "k");
});

test("; && || 와 종료 값", async () => {
  const { sh } = setup();
  assert.equal((await sh("echo a; echo b\necho c")).out, "a\nb\nc\n");
  assert.equal((await sh("false && echo no || echo yes")).out, "yes\n");
  assert.equal((await sh("echo a || echo no && echo b")).out, "a\nb\n");
  assert.equal((await sh("false; echo $?; echo $?")).out, "1\n0\n");
  assert.equal((await sh("false")).exitCode, 1);
  const unknown = await sh("nothing && echo no");
  assert.deepEqual([unknown.out, unknown.stderr, unknown.exitCode], ["", "nothing: command not found\n", 127]);
});

test("따옴표, 이스케이프, 변수, ~", async () => {
  const { sh } = setup({ "/home/n.txt": "h\n" });
  const out = async (command: string, env?: Record<string, string>) => (await sh(command, { env })).out;
  const env = { V: "a  b", EMPTY: "", STAR: "*" };

  assert.equal(await out(`args 'a b' "c d" e\\ f "" g'h'"i"`), "[a b][c d][e f][][ghi]\n");
  assert.equal(await out(`args '$V' "\\$V \\" \\n" a\\\nb # 주석`, env), '[$V][$V " \\n][ab]\n');
  assert.equal(await out(`args $V "$V" x\${V}y $EMPTY "$EMPTY" $NONE`, env), "[a][b][a  b][xa][by][]\n");
  assert.equal(await out(`args "$STAR" a$ $`, env), "[*][a$][$]\n");
  assert.equal(await out(`X=1; args $X; Y="p q" args $Y; args "$Y"`), "[1]\n\n[]\n");
  assert.equal(await out(`Z=2 args z; args "[$Z]"`), "[z]\n[[]]\n");
  assert.equal(await out(`args ~ ~/a '~' a~`), "[G:/home][G:/home/a][~][a~]\n");
  assert.equal(await out(`cat ~/n.txt`), "h\n");
  assert.equal((await sh("cat '~'")).exitCode, 1);
});

test("와일드카드", async () => {
  const { sh, drive } = setup({
    "/a.md": "",
    "/b.md": "",
    "/c.txt": "",
    "/.hidden.md": "",
    "/d/e.md": "",
    "/d/f/g.md": "",
    "/d/.x/y.md": "",
  });
  const out = async (command: string, env?: Record<string, string>) => (await sh(command, { env })).out.trimEnd();

  assert.equal(await out("args *.md"), "[a.md][b.md]");
  assert.equal(await out("args ?.txt"), "[c.txt]");
  assert.equal(await out("args [ab].md [!a].md [a-b].*"), "[a.md][b.md][b.md][a.md][b.md]");
  assert.equal(await out("args [[:alpha:]].txt"), "[c.txt]");
  assert.equal(await out("args .*.md"), "[.hidden.md]");
  assert.equal(await out("args **/*.md"), "[a.md][b.md][d/e.md][d/f/g.md]");
  assert.equal(await out("args d/**"), "[d/][d/e.md][d/f][d/f/g.md]");
  assert.equal(await out("args d/**/g.md"), "[d/f/g.md]");
  assert.equal(await out("args */"), "[d/]");
  assert.equal(await out("args */e.md"), "[d/e.md]");
  assert.equal(await out("args d/*.md /g/d/*.md G:/d/*.md cfs://G/d/*.md"), "[d/e.md][/g/d/e.md][G:/d/e.md][cfs://G/d/e.md]");
  assert.equal(await out("cd d; args G:/*.txt ../*.txt"), "[G:/c.txt][../c.txt]");
  assert.equal(await out("args /*"), "[/g]");
  // 맞는 것이 없거나 따옴표 안이면 글자 그대로다
  assert.equal(await out(`args *.none no/*.md '*.md' "?.txt" \\*.md [`), "[*.none][no/*.md][*.md][?.txt][*.md][[]");
  assert.equal(await out("args $P", { P: "*.txt" }), "[c.txt]");

  drive.seed("/dup/same.md", { data: "1", id: "11111111aaaa" });
  drive.seed("/dup/same.md", { data: "2", id: "22222222bbbb" });
  assert.equal(await out("args dup/*"), "[dup/same.md~11111111][dup/same.md~22222222]");
  assert.equal(await out("cat dup/*"), "12");
});

test("cwd, 파이프 안의 상태, 확장 없이 부르기", async () => {
  const { sh } = setup({ "/d/a.txt": "A" });
  let result = await sh("cd d && cat a.txt && args $PWD");
  assert.equal(result.out, "A[G:/d]\n");
  assert.equal(formatPath(result.cwd), "G:/d");
  result = await sh("cd d | cat; X=1 | cat; args $PWD $X");
  assert.equal(result.out, "[G:/]\n");
  assert.equal(formatPath(result.cwd), "G:/");
  assert.equal((await sh("echo '*.a b' | each args")).out, "[*.a]\n[b]\n");
  assert.equal((await sh("cat /g/d/a.txt", { cwd: resolvePath("/") })).out, "A");
});

test("지원하지 않는 문법은 아무것도 돌리지 않는다", async () => {
  const { sh, content } = setup({ "/a": "a" });
  for (const command of [
    "rm a; echo $(x)",
    "rm a; echo `x`",
    'rm a; echo "$((1))"',
    "rm a &",
    "rm a; (echo)",
    "rm a; cat << EOF",
    "rm a; for f in *; do echo; done",
    "rm a; echo ${V:-x}",
    "rm a; echo 'open",
    "rm a; | echo",
    "rm a &&",
    "rm a; echo >",
    "rm a; echo 3> x",
  ]) {
    const result = await sh(command);
    assert.equal(result.exitCode, 2, command);
    assert.match(result.stderr, /^cfs: /, command);
  }
  assert.equal(await content("/a"), "a");
});

test("같은 exec 에서 읽은 판을 쓰기에 넘긴다", async () => {
  const { drive, sh, content, options } = setup({ "/r.md": "v1\n", "/d/x": "" });
  // 읽은 뒤에 남이 바꾼 상황
  options.registry.register({
    names: { posix: ["intrude"] },
    run: async () => (await drive.write("/r.md", bytes("other\n")), 0),
  });

  let result = await sh("cat r.md; intrude; echo mine > r.md");
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "cfs: conflict: G:/r.md changed since it was read; saved as G:/r (1).md\n");
  assert.deepEqual(result.conflicts, [{ path: "G:/r.md", copyPath: "G:/r (1).md" }]);
  assert.equal(await content("/r.md"), "other\n");
  assert.equal(await content("/r (1).md"), "mine\n");
  await assert.rejects(drive.stat("/r (2).md"));

  // 다른 표기로 읽어도 같은 파일이다. 경고는 2>&1 로 가려지지 않는다
  result = await sh("cat /g/R.MD; intrude; echo again > r.md 2>&1");
  assert.equal(result.conflicts.length, 1);
  assert.equal(await content("/r.md"), "other\n");

  // 읽지 않고 쓰면 덮어쓴다
  result = await sh("intrude; echo blind > r.md");
  assert.deepEqual(result.conflicts, []);
  assert.equal(await content("/r.md"), "blind\n");

  // 자기가 쓴 것과는 충돌하지 않는다
  result = await sh("cat r.md; echo 1 > r.md; echo 2 >> r.md; echo 3 > r.md; rm r.md; echo 4 > r.md");
  assert.deepEqual(result.conflicts, []);
  assert.equal(await content("/r.md"), "4\n");

  // 덧붙이기는 지금 내용을 읽어 붙인다
  result = await sh("cat r.md; intrude; echo tail >> r.md");
  assert.deepEqual(result.conflicts, []);
  assert.equal(await content("/r.md"), "other\ntail\n");

  // exec 가 다르면 기억하지 않는다
  await sh("cat r.md");
  await drive.write("/r.md", bytes("z"));
  assert.deepEqual((await sh("echo w > r.md")).conflicts, []);
});

test("등록 구조: 방언별 이름과 옵션이 구현 하나를 공유한다", async () => {
  const registry = testRegistry();
  const seen: unknown[] = [];
  registry.register({
    names: { posix: ["cp"], cmd: ["copy"], powershell: ["Copy-Item"] },
    options: [
      { key: "recursive", posix: ["-r", "--recursive"], cmd: ["/s"], powershell: ["-Recurse"] },
      { key: "force", posix: ["-f"], cmd: ["/y"], powershell: ["-Force"] },
      { key: "target", posix: ["-t", "--target"], cmd: ["/t"], powershell: ["-Destination"], value: true },
    ],
    run: async (call: Invocation) => {
      seen.push([call.has("recursive"), call.has("force"), call.value("target"), call.args]);
      return 0;
    },
  });
  const { options } = setup();
  const run = async (command: string) => {
    const result = await exec(command, { ...options, registry });
    return [result.exitCode, result.stderr, seen.pop()];
  };
  const parsed = [0, "", [true, true, "d", ["a"]]];
  for (const command of ["cp -rf -t d a", "cp -rftd a", "cp --recursive -f --target=d a", "cp a -r -f --target d"]) {
    assert.deepEqual(await run(command), parsed, command);
  }
  assert.deepEqual(await run("cp -- -r"), [0, "", [false, false, undefined, ["-r"]]]);
  assert.deepEqual(await run("cp -z a"), [2, "cp: invalid option -- 'z'\n", undefined]);
  assert.deepEqual(await run("cp a -t"), [2, "cp: option requires an argument: -t\n", undefined]);

  const spec = registry.lookup("COPY", "cmd")!;
  assert.equal(spec, registry.lookup("copy-item", "powershell"));
  assert.equal(spec, registry.lookup("cp", "posix"));
  assert.equal(registry.lookup("copy", "posix"), undefined);
  const cmd = parseOptions(spec, ["/S", "/t:d", "/g/a", "a"], "cmd");
  assert.deepEqual([...cmd.options.keys(), ...cmd.args], ["recursive", "target", "/g/a", "a"]);
  const ps = parseOptions(spec, ["-recurse", "-Destination", "d", "a"], "powershell");
  assert.deepEqual([ps.options.get("target"), ps.args], [["d"], ["a"]]);
  assert.throws(() => registry.register({ names: { cmd: ["Copy"] }, run: async () => 0 }), /already registered/);
});

test("stdout 은 바이트 그대로다", async () => {
  const { drive, sh } = setup();
  const data = new Uint8Array([0, 255, 10]);
  await drive.create("/bin", data, true);
  assert.deepEqual((await sh("cat bin")).stdout, data);
  await sh("cat bin bin > two");
  assert.deepEqual(await drive.read("/two"), concat([data, data]));
});

test("서버 코드는 외부 프로세스를 띄우지 않는다", () => {
  const src = new URL("../src/", import.meta.url);
  for (const file of readdirSync(src, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts")) continue;
    assert.doesNotMatch(readFileSync(new URL(file, src), "utf8"), /child_process|worker_threads|node:cluster/, file);
  }
});
