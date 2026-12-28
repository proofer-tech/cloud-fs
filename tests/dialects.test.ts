import assert from "node:assert/strict";
import { test } from "node:test";

import { MemoryAdapter } from "../src/adapters/memory/index.js";
import { detectDialect } from "../src/shell/detect.js";
import { exec, type ExecOptions } from "../src/shell/exec.js";
import { staticMounts } from "../src/shell/fs.js";
import { getProperty, statObject } from "../src/shell/objects.js";
import { CommandRegistry, type Invocation } from "../src/shell/registry.js";
import type { Dialect } from "../src/vfs/errors.js";
import { formatPath, resolvePath } from "../src/vfs/path.js";

const text = (data: Uint8Array) => new TextDecoder().decode(data);

/** 시험용 명령. 실제 명령 구현은 뒤 티켓이 맡는다. */
function testRegistry(): CommandRegistry {
  const registry = new CommandRegistry();
  const print = async (call: Invocation) => (call.stdout.write(`${call.args.join(call.dialect === "cmd" ? "" : " ")}\n`), 0);
  registry.register({ names: { cmd: ["echo"], powershell: ["Write-Output"] }, raw: true, noGlob: true, run: print });
  registry.register({
    names: { cmd: ["args"], powershell: ["args"] },
    raw: true,
    run: async (call) => (call.stdout.write(call.args.map((a) => `[${a}]`).join("") + "\n"), 0),
  });
  registry.register({
    names: { posix: ["cat"], cmd: ["type"], powershell: ["Get-Content"] },
    run: async (call) => {
      if (call.args.length === 0) call.stdout.write(call.stdin.read());
      for (const arg of call.args) {
        for (const path of await call.glob(arg)) call.stdout.write(await call.fs.read(call.resolve(path)));
      }
      return 0;
    },
  });
  registry.register({
    names: { cmd: ["cd"], powershell: ["Set-Location"] },
    run: async (call) => ((call.state.cwd = call.resolve(call.args[0]!)), 0),
  });
  registry.register({
    names: { cmd: ["dir"], powershell: ["Get-ChildItem"] },
    options: [
      { key: "recurse", cmd: ["/s"], powershell: ["-Recurse"] },
      { key: "bare", cmd: ["/b"], powershell: ["-Name"] },
      { key: "filter", powershell: ["-Filter"], value: true },
    ],
    run: async (call) => {
      const dir = call.resolve(call.args[0] ?? ".");
      for (const stat of await call.fs.readdir(dir)) {
        const path = { ...dir, segments: [...dir.segments, stat.name] };
        if (call.dialect === "powershell") call.stdout.writeObject(statObject(stat, path));
        else call.stdout.write(`${stat.name}${call.has("recurse") ? " /s" : ""}${call.has("bare") ? " /b" : ""}\n`);
      }
      return 0;
    },
  });
  // 객체를 속성으로 다루는 명령이 앞 명령의 객체를 받는지 본다.
  registry.register({
    names: { powershell: ["Where-Object"] },
    raw: true,
    noGlob: true,
    run: async (call) => {
      const [name, operator, value] = call.args as [string, string, string];
      assert.equal(operator, "-gt");
      for (const object of call.stdin.readObjects() ?? []) {
        if (Number(getProperty(object, name)) > Number(value)) call.stdout.writeObject(object);
      }
      return 0;
    },
  });
  registry.register({
    names: { powershell: ["Select-Object"] },
    options: [{ key: "property", powershell: ["-Property"], value: true }],
    run: async (call) => {
      const view = [...call.values("property"), ...call.args];
      for (const object of call.stdin.readObjects() ?? []) {
        call.stdout.writeObject({ properties: Object.fromEntries(view.map((n) => [n, getProperty(object, n)])), view });
      }
      return 0;
    },
  });
  registry.register({
    names: { powershell: ["Remove-Item"] },
    options: [
      { key: "force", powershell: ["-Force"] },
      { key: "filter", powershell: ["-Filter"], value: true },
    ],
    run: async (call) => {
      const piped = call.stdin.readObjects()?.map((o) => String(getProperty(o, "FullName")));
      for (const arg of piped ?? call.args) await call.fs.unlink(call.resolve(arg));
      return 0;
    },
  });
  return registry;
}

function setup(files: Record<string, string> = {}) {
  const drive = new MemoryAdapter();
  const other = new MemoryAdapter();
  for (const [path, data] of Object.entries(files)) drive.seed(path, { data });
  other.seed("/sub/o.txt", { data: "other\n" });
  const options: ExecOptions = {
    mounts: staticMounts({ G: drive, H: other }),
    registry: testRegistry(),
    cwd: resolvePath("G:/"),
    home: resolvePath("G:/home"),
  };
  const run = (dialect: Dialect | "auto") => async (command: string, extra: Partial<ExecOptions> = {}) => {
    const result = await exec(command, { ...options, ...extra }, dialect);
    return { ...result, out: text(result.stdout) };
  };
  const content = async (path: string) => text(await drive.read(path));
  return { drive, content, cmd: run("cmd"), ps: run("powershell"), auto: run("auto") };
}

test("cmd: /옵션, &, &&, ||, 리다이렉트, nul", async () => {
  const { cmd, content } = setup({ "/d/a.txt": "A\n" });
  assert.equal((await cmd("dir /S /b d")).out, "a.txt /s /b\n");
  assert.equal((await cmd("dir/s/b d")).out, "a.txt /s /b\n");
  assert.equal((await cmd("echo a & echo b&echo c")).out, "a \nb\nc\n");
  assert.equal((await cmd("type nofile || echo no && echo yes")).out, "no \nyes\n");
  await cmd("echo one> o.txt & echo two>>o.txt & type nul > empty.txt & type nofile 2>nul");
  assert.equal(await content("/o.txt"), "one \ntwo \n");
  assert.equal(await content("/empty.txt"), "");
  const both = await cmd("type nofile > all.txt 2>&1");
  assert.equal(both.stderr, "");
  assert.equal(await content("/all.txt"), "The system cannot find the file specified.\n");
  assert.equal((await cmd("type d\\a.txt | type")).out, "A\n");
});

test("cmd: %VAR%, ^, 따옴표, 괄호, 와일드카드", async () => {
  const { cmd } = setup({ "/a.txt": "", "/B.TXT": "", "/.h.txt": "", "/noext": "", "/d/x.md": "x\n" });
  const out = async (command: string, env?: Record<string, string>) => (await cmd(command, { env })).out.trimEnd();
  const env = { Name: "a b" };

  assert.equal(await out(`args %NAME% "%name%" %none% 100% %%`, env), "[a][b][a b][%none%][100%][%%]");
  assert.equal(await out(`args ^%Name^% a^&b "c^d" e^ f G:\\x\\ ~`, env), "[%Name%][a&b][c^d][e f][G:\\x\\][~]");
  assert.equal(await out("echo %CD% %ERRORLEVEL% %userprofile%"), "G:\\ 0 G:\\home");
  assert.equal(await out("args 보고서 (1).md 'q'"), "[보고서][(1).md]['q']");
  assert.equal(await out("args *.txt"), "[.h.txt][a.txt][B.TXT]");
  assert.equal(await out("args d\\*.MD [a].txt"), "[d\\x.md][[a].txt]");
  assert.equal(await out("args *.*"), "[.h.txt][a.txt][B.TXT][d][noext]");
  assert.equal(await out(`args "d\\*.md"`), "[d\\*.md]");
  assert.equal(await out(`type "d\\*.md"`), "x");
  assert.equal(await out("echo *.txt"), "*.txt");
});

test("cmd: X: 드라이브 전환은 드라이브마다 위치를 기억한다", async () => {
  const { cmd } = setup({ "/d/a.txt": "A\n" });
  let result = await cmd("cd d & H: & cd sub & type o.txt & G: & type a.txt & type H:o.txt");
  assert.deepEqual([result.out, result.stderr], ["other\nA\nother\n", ""]);
  assert.equal(formatPath(result.cwd), "G:/d");
  assert.deepEqual(result.driveCwd, { G: ["d"], H: ["sub"] });
  result = await cmd("h:", { driveCwd: result.driveCwd });
  assert.equal(formatPath(result.cwd), "H:/sub");
  result = await cmd("Q:");
  assert.deepEqual([result.stderr, result.exitCode], ["The system cannot find the drive specified.\n", 1]);
  assert.equal((await cmd("cd\\ & type d\\a.txt", { cwd: resolvePath("G:/d") })).out, "A\n");
});

test("cmd: 에러 문구와 종료 값", async () => {
  const { cmd } = setup();
  const failed = async (command: string) => {
    const { stderr, exitCode } = await cmd(command);
    return [exitCode, stderr];
  };
  assert.deepEqual(await failed("nope"), [
    9009,
    "'nope' is not recognized as an internal or external command,\noperable program or batch file.\n",
  ]);
  assert.deepEqual(await failed("type nofile"), [1, "The system cannot find the file specified.\n"]);
  assert.deepEqual(await failed("dir /z"), [1, 'Invalid switch - "/z".\n']);
  const syntax = await failed("echo a & (echo b");
  assert.equal(syntax[0], 1);
  assert.match(String(syntax[1]), /^The syntax of the command is incorrect\.\n/);
});

test("PowerShell: -옵션, 별칭, 줄여 쓰기", async () => {
  const { ps, drive } = setup({ "/d/a.txt": "A\n", "/x": "", "/y": "" });
  for (const command of ["Get-Content d\\a.txt", "gc d/a.txt", "CAT d\\a.txt", "type G:\\d\\a.txt"]) {
    assert.equal((await ps(command)).out, "A\n", command);
  }
  assert.equal((await ps("sl d; cat a.txt")).out, "A\n");
  assert.equal((await ps("gci -rec -filter:*.md d")).stderr, "");
  // 값 옵션의 와일드카드는 해석기가 풀지 않는다
  assert.equal((await ps("ri -Filter * x, y")).stderr, "");
  await assert.rejects(drive.stat("/x"));
  await assert.rejects(drive.stat("/y"));
});

test("PowerShell: 따옴표, 백틱, $env:, 변수, 대입", async () => {
  const { ps } = setup({ "/a.txt": "", "/home/h.txt": "H" });
  const out = async (command: string, env?: Record<string, string>) => (await ps(command, { env })).out.trimEnd();
  const env = { Name: "a b" };

  assert.equal(await out("args $env:NAME \"$env:name\" '$env:name' ${env:Name}", env), "[a b][a b][$env:name][a b]");
  assert.equal(await out("args a` b `$x \"`\"q`\" `n\" 'it''s' \"\"\"\" c:\\d\\"), '[a b][$x]["q" \n][it\'s]["][c:\\d\\]');
  assert.equal(await out("args one `\n  two # 주석"), "[one][two]");
  assert.equal(await out("$x = 'v w'; $env:Y=z; args $x $env:y $none $null $true"), "[v w][z][True]");
  assert.equal(await out("args $HOME $PWD { $_.Length -gt 0 }"), "[G:\\home][G:\\][{ $_.Length -gt 0 }]");
  assert.equal(await out("Get-Content ~\\h.txt"), "H");
  assert.equal(await out("Get-Content '*.none' 2>$null; Write-Output *.txt"), "*.txt");
});

test("PowerShell: 2>, *>, 2>&1, &&, ||", async () => {
  const { ps, content } = setup({ "/a.txt": "A\n" });
  const missing = "Get-Content: Cannot find path 'nofile' because it does not exist.\n";
  let result = await ps("cat a.txt, nofile *> all.txt");
  assert.deepEqual([result.out, result.stderr], ["", ""]);
  assert.match(await content("/all.txt"), /^A\nGet-Content: Cannot find path /);
  result = await ps("cat nofile 2> err.txt || Write-Output no && Write-Output yes");
  assert.equal(result.out, "no\nyes\n");
  assert.match(await content("/err.txt"), /Cannot find path/);
  assert.match((await ps("cat nofile 2>&1")).out, /^Get-Content: Cannot find path/);
  assert.equal((await ps("cat nofile")).stderr.replace(/'.*'/, "'nofile'"), missing);
});

test("PowerShell: 에러 문구와 종료 값", async () => {
  const { ps } = setup();
  const failed = async (command: string) => {
    const { stderr, exitCode } = await ps(command);
    return [exitCode, stderr];
  };
  assert.deepEqual(await failed("Get-Nope"), [
    1,
    "Get-Nope: The term 'Get-Nope' is not recognized as a name of a cmdlet, function, script file, or executable program.\n",
  ]);
  assert.deepEqual(await failed("gci -Depth 1"), [1, "Get-ChildItem: A parameter cannot be found that matches parameter name 'Depth'.\n"]);
  assert.deepEqual(await failed("gci -Filter"), [1, "Get-ChildItem: Missing an argument for parameter 'Filter'.\n"]);
  assert.deepEqual(await failed("ri -F x"), [1, "Remove-Item: Parameter cannot be processed because the parameter name 'F' is ambiguous.\n"]);
  for (const command of ["(gci)", "args $(1)", "args @(1)", "cat < a", "& foo", "args 'open", "args a,"]) {
    const [exitCode, stderr] = await failed(command);
    assert.equal(exitCode, 1, command);
    assert.match(String(stderr), /^ParserError: /, command);
  }
});

test("PowerShell 파이프라인에는 stat 속성을 가진 객체가 흐른다", async () => {
  const { ps, content, drive } = setup({ "/d/big.txt": "0123456789", "/d/small.txt": "1" });
  assert.equal(
    (await ps("gci d | where Length -gt 5 | select Name, Length")).out,
    "Name    Length\n----    ------\nbig.txt     10\n",
  );
  assert.match((await ps("gci d")).out, /^Mode +LastWriteTime +Length Name\n[- ]+\n-a---- +\d{4}-\d\d-\d\d \d\d:\d\d +10 big\.txt\n/);
  const list = await ps("gci d | where length -gt 5 | select -Property Name, Length, FullName, Extension, PSIsContainer");
  assert.match(list.out, /^Name +: big\.txt\nLength +: 10\nFullName +: G:\\d\\big\.txt\nExtension +: \.txt\nPSIsContainer : False\n$/);
  // 파일에는 화면과 같은 글자가 들어간다
  await ps("gci d | select Name > names.txt");
  assert.equal(await content("/names.txt"), "Name\n----\nbig.txt\nsmall.txt\n");
  await ps("gci d | where Length -gt 5 | Remove-Item");
  await assert.rejects(drive.stat("/d/big.txt"));
  await drive.stat("/d/small.txt");
  // 걸러서 0개면 뒤 명령은 빈 목록을 받는다
  const none = await ps("gci d | where Length -gt 99 | select Name");
  assert.deepEqual([none.out, none.stderr, none.exitCode], ["", "", 0]);
  drive.seed("/d/sub");
  assert.match((await ps("gci d")).out, /\nd----- .* sub\n/);
});

test("shell auto 판정", async () => {
  const cases: [string, Dialect][] = [
    ["Get-ChildItem", "powershell"],
    ["remove-item -Recurse x", "powershell"],
    ["  Get-Content a.txt | sort", "powershell"],
    ["(Get-Content a.txt) -replace 'a','b'", "powershell"],
    ["dir /s", "cmd"],
    ["dir/s", "cmd"],
    ["del /f /q a", "cmd"],
    ["cd /d G:\\x", "cmd"],
    ["echo %USERPROFILE%", "cmd"],
    ['type "%F%"', "cmd"],
    ['find /c /v "" a.txt', "cmd"],
    ["cd x & rmdir /s/q y", "cmd"],
    ["ls -l", "posix"],
    ["ls /g", "posix"],
    ["dir /g", "posix"],
    ["cd /d", "posix"],
    ["mkdir /g/new", "posix"],
    ["rmdir /g/s", "posix"],
    ["find /c -name x", "posix"],
    ["apt-get install x", "posix"],
    ["date '+%H%M%S'", "posix"],
    ["echo 'dir /s'", "posix"],
    ["cat a.txt", "posix"],
  ];
  for (const [command, expected] of cases) assert.equal(detectDialect(command), expected, command);

  const { auto, content } = setup({ "/a.txt": "A\n" });
  let result = await auto("Get-Content a.txt");
  assert.deepEqual([result.out, result.stderr, result.dialect], ["A\n", "cfs: shell auto: powershell\n", "powershell"]);
  result = await auto("cat a.txt 2>&1 > o.txt");
  assert.deepEqual([result.stderr, await content("/o.txt")], ["cfs: shell auto: posix\n", "A\n"]);
  assert.equal((await auto("dir /b")).stderr, "cfs: shell auto: cmd\n");
});
