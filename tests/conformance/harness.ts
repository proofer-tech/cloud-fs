// 같은 명령을 실제 셸과 cloud-fs 에 돌리고 결과를 같은 꼴로 만든다.
// 비교하는 것은 stdout, exit code, 실행 뒤의 파일 트리다. 에러 문구(stderr)는 셸마다 달라 비교하지 않는다.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { MemoryAdapter } from "../../src/adapters/memory/index.js";
import { createRegistry } from "../../src/commands/index.js";
import { exec } from "../../src/shell/exec.js";
import { staticMounts } from "../../src/shell/fs.js";
import type { Dialect } from "../../src/vfs/errors.js";
import { resolvePath } from "../../src/vfs/path.js";

/** 두 쪽에 똑같이 깔리는 파일. `/` 로 끝나면 빈 폴더다. */
export const FIXTURES: Record<string, string> = {
  "a.txt": "alpha\nbeta\ngamma\n",
  "num.txt": "10\n9\n2\n2\n",
  "k.txt": "b:2\na:10\nc:1\n",
  "한글.txt": "가나다\n나비\n",
  "sub/b.md": "Beta 2\n",
  "sub/c.txt": "c\n",
  "empty/": "",
};

export interface Outcome {
  stdout: string;
  code: number;
  /** 작업 폴더 아래의 `경로 -> 내용`. 폴더는 `/` 로 끝난다. */
  tree: Record<string, string>;
  stderr: string;
}

export interface Scenario {
  command: string;
  /** 실제 셸에서 명령 이름이나 표기가 다를 때만 준다. */
  real?: string;
  stdin?: string;
  /** 두 stdout 에 똑같이 적용한다. 셸 구현에 따라 달라지는 순서나 머리글을 맞춘다. */
  normalize?: (stdout: string) => string;
  /** 아직 고치지 않은 불일치. 후속 티켓 해시를 적는다. 비교는 돌리되 실패로 세지 않는다. */
  todo?: string;
  /** 등급 B. 결과가 같지 않은 것이 정해진 동작이다. 양쪽 결과를 각각 단언한다. */
  differs?: { why: string; check: (real: Outcome, cfs: Outcome) => void };
}

export const sortLines = (text: string) => text.split("\n").filter(Boolean).sort().join("\n");

const decode = (data: Uint8Array) => new TextDecoder().decode(data);
const lf = (text: string) => text.replaceAll("\r\n", "\n");

function makeDir(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cfs-")));
  const work = join(root, "w");
  mkdirSync(work);
  for (const [path, data] of Object.entries(FIXTURES)) {
    if (path.endsWith("/")) mkdirSync(join(work, path), { recursive: true });
    else {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), data);
    }
  }
  return root;
}

function diskTree(dir: string, prefix = ""): Record<string, string> {
  const tree: Record<string, string> = {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const name = prefix + entry.name;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(tree, { [`${name}/`]: "" }, diskTree(path, `${name}/`));
    else tree[name] = lf(readFileSync(path, "utf8"));
  }
  return tree;
}

async function driveTree(drive: MemoryAdapter, dir: string, prefix = ""): Promise<Record<string, string>> {
  const tree: Record<string, string> = {};
  for (const entry of await drive.readdir(dir)) {
    const name = prefix + entry.name;
    const path = `${dir}/${entry.name}`;
    if (entry.kind === "dir") Object.assign(tree, { [`${name}/`]: "" }, await driveTree(drive, path, `${name}/`));
    else tree[name] = lf(decode(await drive.read(path)));
  }
  return tree;
}

export function findPwsh(): boolean {
  return spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"]).status === 0;
}

function runReal(dialect: Dialect, command: string, cwd: string, stdin: string) {
  const options = { cwd, input: stdin, env: { ...process.env, LC_ALL: "C.UTF-8" }, timeout: 60_000 };
  if (dialect === "posix") return spawnSync("bash", ["--norc", "--noprofile", "-c", command], options);
  if (dialect === "cmd") {
    // 한글이 깨지지 않게 코드 페이지를 UTF-8 로 바꾼다. 인자는 다시 따옴표로 감싸지 않는다.
    return spawnSync("cmd.exe", ["/d", "/s", "/c", `"chcp 65001>nul & ${command}"`], {
      ...options,
      windowsVerbatimArguments: true,
    });
  }
  const setup = "[Console]::OutputEncoding=[Text.UTF8Encoding]::new(); $PSStyle.OutputRendering='PlainText'; ";
  return spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", setup + command], options);
}

/** 작업 폴더의 절대 경로를 `<W>` 로 바꾼다. PowerShell 은 리눅스에서 `/`, cloud-fs 에서 `\` 를 써서 하나로 맞춘다. */
function normalizeStdout(dialect: Dialect, text: string, roots: string[]): string {
  let out = lf(text).replace(/^\uFEFF/, "");
  for (const root of roots) {
    const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(escaped, dialect === "posix" ? "g" : "gi"), "<W>");
  }
  return dialect === "powershell" ? out.replaceAll("\\", "/") : out;
}

export async function compare(dialect: Dialect, scenario: Scenario): Promise<{ real: Outcome; cfs: Outcome }> {
  const stdin = scenario.stdin ?? "";
  const root = makeDir();
  const work = join(root, "w");
  let real: Outcome;
  try {
    const result = runReal(dialect, scenario.real ?? scenario.command, work, stdin);
    if (result.error) throw result.error;
    real = {
      stdout: normalizeStdout(dialect, decode(result.stdout), [work, work.replaceAll("\\", "/")]),
      stderr: decode(result.stderr),
      code: result.status ?? -1,
      tree: diskTree(work),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const drive = new MemoryAdapter();
  for (const [path, data] of Object.entries(FIXTURES)) {
    if (path.endsWith("/")) drive.seed(`/w/${path}`);
    else drive.seed(`/w/${path}`, { data });
  }
  const result = await exec(
    scenario.command,
    { mounts: staticMounts({ G: drive }), registry: createRegistry(), cwd: resolvePath("G:/w"), stdin },
    dialect,
  );
  const cfs: Outcome = {
    stdout: normalizeStdout(dialect, decode(result.stdout), ["G:\\w", "G:/w"]),
    stderr: result.stderr,
    code: result.exitCode,
    tree: await driveTree(drive, "/w"),
  };

  if (scenario.normalize) {
    real.stdout = scenario.normalize(real.stdout);
    cfs.stdout = scenario.normalize(cfs.stdout);
  }
  return { real, cfs };
}

/** 실제 셸의 판 번호. 실행 기록에 남긴다. */
export function shellVersion(dialect: Dialect): string {
  if (dialect === "posix") return decode(execFileSync("bash", ["--version"])).split("\n")[0]!;
  if (dialect === "cmd") return decode(execFileSync("cmd.exe", ["/d", "/c", "ver"])).trim();
  return decode(execFileSync("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"])).trim();
}
