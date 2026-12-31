// MCP 도구: `exec` 와 기본 연산마다 하나씩의 `fs_*`(`스펙/인터페이스.md`). `fs_*` 는 `cfs <연산>` 명령을
// 인자 배열 그대로 불러서 exec 와 같은 동작을 한다. 모든 결과에 그 호출의 워크스페이스를 싣는다.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { createRegistry } from "../commands/index.js";
import { child, entryJson } from "../commands/common.js";
import { teamOf, type User } from "../mounts/context.js";
import type { Services } from "../server/services.js";
import { exec, PARSERS, type ExecResult } from "../shell/exec.js";
import { ShellFs } from "../shell/fs.js";
import { presentOutput } from "../shell/present.js";
import { isReadOnly } from "../shell/readonly.js";
import { SessionBusy, type SessionState } from "../store/sessions.js";
import { PERSONAL_WORKSPACE } from "../store/teams.js";
import { isVfsError } from "../vfs/errors.js";
import { formatPath, resolvePath, VIRTUAL_ROOT, type CfsPath } from "../vfs/path.js";
import { INTRO } from "./intro.js";

const registry = createRegistry();

export interface Caller {
  user: User;
  sessionId: string;
}

/** 한 호출이 서 있는 자리. */
interface Place {
  workspace: string;
  cwd: CfsPath;
  dirStack: CfsPath[];
  driveCwd: Record<string, string[]>;
  home?: CfsPath;
  /** 저장된 위치의 워크스페이스. */
  saved: string;
  warning: string;
}

const workspaceName = (name: string | undefined) => teamOf(name) ?? PERSONAL_WORKSPACE;

/** 호출의 `workspace` 입력이 세션 값보다 먼저다. 다른 워크스페이스의 위치는 이어 쓰지 않는다. */
async function place(services: Services, user: User, state: SessionState, requested?: string): Promise<Place> {
  const saved = workspaceName(state.workspace);
  let workspace = requested === undefined ? saved : workspaceName(requested);
  let warning = "";
  let home: CfsPath | undefined;
  try {
    home = await services.session(user, workspace).control.home(workspace);
  } catch (error) {
    // 저장한 팀에서 빠졌으면 모든 호출이 막히지 않게 개인으로 돌아간다. 직접 고른 것은 그대로 실패다.
    if (requested !== undefined || workspace === PERSONAL_WORKSPACE || !isVfsError(error, "EACCES")) throw error;
    warning = `cfs: no longer a member of ${workspace}; switched to ${PERSONAL_WORKSPACE}\n`;
    workspace = PERSONAL_WORKSPACE;
    home = await services.session(user, workspace).control.home(workspace);
  }
  const same = workspace === saved;
  return {
    workspace,
    cwd: (same ? state.cwd : undefined) ?? VIRTUAL_ROOT,
    dirStack: same ? state.dirStack : [],
    driveCwd: (same ? state.driveCwd : undefined) ?? {},
    home,
    saved,
    warning,
  };
}

function options(services: Services, { user, sessionId }: Caller, at: Place) {
  const { mounts, control } = services.session(user, at.workspace, sessionId);
  return {
    mounts,
    control,
    registry,
    workspace: at.workspace,
    cwd: at.cwd,
    home: at.home,
    dirStack: at.dirStack,
    driveCwd: at.driveCwd,
  };
}

function reply(payload: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
    ...(isError ? { isError } : {}),
  };
}

/** 도구 밖으로 던지면 워크스페이스 표시가 빠지므로 여기서 결과로 바꾼다. */
async function guarded(
  services: Services,
  caller: Caller,
  requested: string | undefined,
  work: () => Promise<ReturnType<typeof reply>>,
) {
  try {
    return await work();
  } catch (error) {
    if (!isVfsError(error) && !(error instanceof SessionBusy)) console.error(error);
    const workspace =
      requested ?? (await services.sessions.read(caller.user.sub, caller.sessionId).catch(() => undefined))?.workspace ?? PERSONAL_WORKSPACE;
    const known = isVfsError(error) || error instanceof SessionBusy;
    return reply(
      { workspace, error: known ? error.message : "internal error", ...(isVfsError(error) ? { errno: error.code } : {}) },
      true,
    );
  }
}

const WORKSPACE = z.string().optional().describe("Workspace for this call (`me` or a team name). Defaults to the session's.");
const PATH = z.string().describe("Path such as `G:/folder/file.md`. Relative paths start at the session's current directory.");
const DRIVE = z.string().optional().describe("Drive such as `G:`. Defaults to the current drive, or every mounted drive.");

type Args = Record<string, any>;

interface FsTool {
  description: string;
  input: z.ZodRawShape;
  /** `cfs` 뒤에 붙일 연산 이름과 옵션, 위치 인자. */
  call(args: Args): { op: string; options?: Record<string, string | number | boolean | undefined>; operands?: (string | undefined)[]; stdin?: Uint8Array };
  /** 바꾸는 연산은 세션 큐를 탄다. */
  writes?: boolean;
  /** 출력이 JSON 이 아니라 바이트다. */
  bytes?: boolean;
}

const content = (args: Args): Uint8Array | undefined =>
  args.content === undefined ? undefined : new Uint8Array(Buffer.from(args.content, args.encoding === "base64" ? "base64" : "utf8"));

const CONTENT = {
  content: z.string().describe("File content."),
  encoding: z.enum(["utf-8", "base64"]).optional().describe("Encoding of `content`. Default utf-8."),
};

/** `rename` 처럼 경로 둘을 받는 연산. */
const pair = (op: string, description: string, writes = true): FsTool => ({
  description,
  input: { from: PATH, to: PATH },
  writes,
  call: (a) => ({ op, operands: [a.from, a.to] }),
});

/** 경로 하나를 받는 연산. */
const single = (op: string, description: string, writes = false): FsTool => ({
  description,
  input: { path: PATH },
  writes,
  call: (a) => ({ op, operands: [a.path] }),
});

/** 도구 검색에 걸리게 자주 쓰는 도구에만 붙인다. 긴 검색어 목록은 `exec` 에 있다. */
const DRIVES = "Google Drive / OneDrive (구글드라이브, 원드라이브)";

const FS_TOOLS: Record<string, FsTool> = {
  fs_stat: single("stat", "Kind, size, times, version, hash and web link of one item."),
  fs_readdir: single("readdir", `List a ${DRIVES} folder: its children with their stat.`),
  fs_read: {
    description: `Read bytes of a ${DRIVES} file. Returns the file version to pass to fs_write as if_version.`,
    input: { path: PATH, offset: z.number().int().min(0).optional(), length: z.number().int().min(0).optional() },
    bytes: true,
    call: (a) => ({ op: "read", options: { offset: a.offset, length: a.length }, operands: [a.path] }),
  },
  fs_write: {
    description: `Write a whole ${DRIVES} file. If if_version differs from the current version the original stays and a \`name (1)\` copy is written.`,
    input: { path: PATH, ...CONTENT, if_version: z.string().optional() },
    writes: true,
    call: (a) => ({ op: "write", options: { "if-version": a.if_version }, operands: [a.path], stdin: content(a) }),
  },
  fs_create: {
    description: "Create a file. With exclusive it fails when the file exists.",
    input: { path: PATH, content: CONTENT.content.optional(), encoding: CONTENT.encoding, exclusive: z.boolean().optional() },
    writes: true,
    call: (a) => ({ op: "create", options: { exclusive: a.exclusive }, operands: [a.path], stdin: content(a) }),
  },
  fs_mkdir: single("mkdir", "Create a folder.", true),
  fs_rename: {
    description: "Move or rename inside one mount.",
    input: { from: PATH, to: PATH, replace: z.boolean().optional() },
    writes: true,
    call: (a) => ({ op: "rename", options: { replace: a.replace }, operands: [a.from, a.to] }),
  },
  fs_unlink: single("unlink", "Move a file to the trash.", true),
  fs_rmdir: single("rmdir", "Move an empty folder to the trash.", true),
  fs_copy: pair("copy", "Server-side copy of one file inside a mount."),
  fs_symlink: {
    description: "Create a link at `path` that points to `target`.",
    input: { target: PATH, path: PATH },
    writes: true,
    call: (a) => ({ op: "symlink", operands: [a.target, a.path] }),
  },
  fs_readlink: single("readlink", "Target of a link."),
  fs_utimens: {
    description: "Set the modification time.",
    input: { path: PATH, mtime: z.string().describe("ISO 8601") },
    writes: true,
    call: (a) => ({ op: "utimens", operands: [a.path, a.mtime] }),
  },
  fs_search: {
    description: `Full-text search of ${DRIVES} files by the drive service.`,
    input: { text: z.string(), path: PATH.optional() },
    call: (a) => ({ op: "search", options: { json: true }, operands: [a.text, a.path] }),
  },
  fs_export: {
    description: "Download a native document as md, docx, pdf or csv.",
    input: { path: PATH, format: z.string() },
    bytes: true,
    call: (a) => ({ op: "export", operands: [a.path, a.format] }),
  },
  fs_trash_list: {
    description: "Items in the trash.",
    input: { drive: DRIVE },
    call: (a) => ({ op: "trash_list", operands: [a.drive] }),
  },
  fs_restore: {
    description: "Restore from the trash by id or by the path before deletion.",
    input: { item: z.string().describe("Trash id or original path."), drive: DRIVE },
    writes: true,
    call: (a) => ({ op: "restore", options: { drive: a.drive, json: true }, operands: [a.item] }),
  },
  fs_versions: single("versions", "Version history of a file."),
  fs_changes: {
    description: "Change history of a drive. Without cursor only returns the current cursor.",
    input: { drive: DRIVE, cursor: z.string().optional() },
    call: (a) => ({ op: "changes", options: { cursor: a.cursor }, operands: [a.drive] }),
  },
  fs_quota: {
    description: "Used and total capacity of a drive.",
    input: { drive: DRIVE },
    call: (a) => ({ op: "quota", operands: [a.drive] }),
  },
};

function argv(tool: ReturnType<FsTool["call"]>): string[] {
  const flags = Object.entries(tool.options ?? {}).flatMap(([name, value]) =>
    value === undefined || value === false ? [] : [value === true ? `--${name}` : `--${name}=${value}`],
  );
  return ["cfs", tool.op, ...flags, "--", ...(tool.operands ?? []).filter((v): v is string => v !== undefined)];
}

const text = (data: Uint8Array) => new TextDecoder().decode(data);

async function runFs(services: Services, caller: Caller, tool: FsTool, args: Args) {
  const { user, sessionId } = caller;
  const work = async (state: SessionState) => {
    const at = await place(services, user, state, args.workspace);
    const call = tool.call(args);
    const shared = options(services, caller, at);
    const run = (command: ReturnType<FsTool["call"]>): Promise<ExecResult> =>
      exec("", { ...shared, argv: argv(command), stdin: command.stdin }, "posix");

    // 읽기 전에 판을 본다. 그 사이에 바뀌면 쓸 때 충돌로 판정되어 원본이 덮이지 않는다.
    let version: string | undefined;
    if (call.op === "read") {
      const stat = await run({ op: "stat", operands: call.operands });
      if (stat.exitCode === 0) version = (JSON.parse(text(stat.stdout)) as { version: string }).version;
    }
    const result = await run(call);
    const failed = result.exitCode !== 0 && result.stderr !== "";
    const payload: Record<string, unknown> = { workspace: at.workspace };
    const messages = at.warning + result.stderr;
    if (failed) {
      payload.error = messages.trimEnd();
      if (result.errno) payload.errno = result.errno;
    } else if (messages) payload.warnings = messages.trimEnd();
    if (tool.bytes) {
      if (!failed) {
        const shown = presentOutput(result.stdout);
        payload.content = shown.stdout;
        payload.encoding = shown.encoding;
        if (shown.nextOffset !== undefined) payload.next_offset = (args.offset ?? 0) + shown.nextOffset;
        if (version !== undefined) payload.version = version;
      }
    } else if (result.stdout.length > 0) payload.result = JSON.parse(text(result.stdout));
    return reply(payload, failed);
  };

  if (!tool.writes) return work(await services.sessions.read(user.sub, sessionId));
  return (await services.sessions.exclusive(user.sub, sessionId, async (state) => ({ result: await work(state) }))).result;
}

/**
 * exec 가 스스로 멈추는 시간. 함수 한도(300초)와 Claude Code 가 소식 없는 도구를 끊는 시간(300초)보다
 * 먼저 답해야 어디까지 했는지 알릴 수 있다.
 */
const EXEC_SECONDS = 240;

/**
 * 읽기만 하는 exec 의 한도. 줄을 서지 않으니 앞 호출을 기다리지 않지만, 클라이언트가 도구를 끊는
 * 60초(claude.ai 커넥터에서 실측)보다 먼저 답해야 그때까지 찾은 것을 돌려줄 수 있다.
 */
const READ_EXEC_SECONDS = 50;

interface ExecArgs {
  command: string;
  shell?: "auto" | "posix" | "cmd" | "powershell";
  cwd?: string;
  workspace?: string;
  stdin?: string;
  offset?: number;
}

async function runExec(services: Services, caller: Caller, args: ExecArgs) {
  const { user, sessionId } = caller;
  if (isReadOnly(args.command, args.shell ?? "auto", registry, (dialect, source) => PARSERS[dialect](source))) {
    return runReadOnlyExec(services, caller, args);
  }
  // 앞 호출을 기다린 시간도 한도에 든다.
  const limit = { at: Date.now() + EXEC_SECONDS * 1000, seconds: EXEC_SECONDS };
  const turn = await services.sessions.exclusive(user.sub, sessionId, async (state) => {
    const at = await place(services, user, state, args.workspace);
    const shared = options(services, caller, at);
    if (args.cwd !== undefined) {
      const cwd = resolvePath(args.cwd, { cwd: at.cwd, home: at.home, dialect: "powershell" });
      const stat = await new ShellFs(shared.mounts, at.workspace).stat(cwd);
      if (stat.kind !== "dir" && stat.kind !== "symlink") {
        return { result: reply({ workspace: at.workspace, error: `cwd is not a folder: ${formatPath(cwd)}`, errno: "ENOTDIR" }, true) };
      }
      shared.cwd = cwd;
    }
    const run = await exec(args.command, { ...shared, stdin: args.stdin, limit }, args.shell ?? "auto");
    const out = presentOutput(run.stdout, { offset: args.offset });
    const errors = presentOutput(new TextEncoder().encode(at.warning + run.stderr));
    const payload = {
      workspace: run.workspace,
      stdout: out.stdout,
      stderr: errors.stdout + (errors.note ?? "") + (out.note ?? ""),
      exit_code: run.exitCode,
      cwd: formatPath(run.cwd),
      ...(out.encoding === "base64" ? { encoding: out.encoding } : {}),
      ...(out.nextOffset === undefined ? {} : { next_offset: out.nextOffset }),
    };
    // `workspace` 입력은 그 호출에만 쓴다. 저장된 워크스페이스의 위치는 `cfs ws use` 가 없으면 그대로 둔다.
    const borrowed = at.workspace !== at.saved && run.workspace === at.workspace && args.workspace !== undefined;
    const next: SessionState = {
      ...(run.workspace === PERSONAL_WORKSPACE ? {} : { workspace: run.workspace }),
      cwd: run.cwd,
      dirStack: run.dirStack,
      driveCwd: run.driveCwd,
    };
    return { result: reply(payload), ...(borrowed ? {} : { state: next }) };
  });
  if (turn.committed) return turn.result;
  const payload = turn.result.structuredContent;
  return reply(
    { ...payload, stderr: `${String(payload.stderr ?? "")}cfs: the session moved on; the current directory was not saved\n` },
    turn.result.isError,
  );
}

/**
 * 읽기만 하는 명령은 줄을 서지 않고 저장된 위치에서 돌린다. 위치도 워크스페이스도 바꾸지 않으니
 * 저장할 것이 없다. 같은 세션의 쓰기와 동시에 돌 수 있고, 그때 읽는 것은 그 순간 드라이브의 내용이다.
 */
async function runReadOnlyExec(services: Services, caller: Caller, args: ExecArgs) {
  const limit = { at: Date.now() + READ_EXEC_SECONDS * 1000, seconds: READ_EXEC_SECONDS };
  const state = await services.sessions.read(caller.user.sub, caller.sessionId);
  const at = await place(services, caller.user, state, args.workspace);
  const shared = options(services, caller, at);
  if (args.cwd !== undefined) {
    const cwd = resolvePath(args.cwd, { cwd: at.cwd, home: at.home, dialect: "powershell" });
    const stat = await new ShellFs(shared.mounts, at.workspace).stat(cwd);
    if (stat.kind !== "dir" && stat.kind !== "symlink") {
      return reply({ workspace: at.workspace, error: `cwd is not a folder: ${formatPath(cwd)}`, errno: "ENOTDIR" }, true);
    }
    shared.cwd = cwd;
  }
  const run = await exec(args.command, { ...shared, stdin: args.stdin, limit }, args.shell ?? "auto");
  const out = presentOutput(run.stdout, { offset: args.offset });
  const errors = presentOutput(new TextEncoder().encode(at.warning + run.stderr));
  return reply({
    workspace: run.workspace,
    stdout: out.stdout,
    stderr: errors.stdout + (errors.note ?? "") + (out.note ?? ""),
    exit_code: run.exitCode,
    cwd: formatPath(run.cwd),
    ...(out.encoding === "base64" ? { encoding: out.encoding } : {}),
    ...(out.nextOffset === undefined ? {} : { next_offset: out.nextOffset }),
  });
}

async function runOntology(services: Services, caller: Caller, args: { path?: string; offset?: number; workspace?: string }) {
  const state = await services.sessions.read(caller.user.sub, caller.sessionId);
  const at = await place(services, caller.user, state, args.workspace);
  const shared = options(services, caller, at);
  const warnings = at.warning ? { warnings: at.warning.trimEnd() } : {};
  if (args.path === undefined) {
    const run = await exec("", { ...shared, argv: ["cfs", "ontology", "--json"] }, "posix");
    const found = run.stdout.length > 0 ? (JSON.parse(text(run.stdout)) as string[]) : [];
    const messages = (at.warning + run.stderr).trimEnd();
    return reply({ workspace: at.workspace, result: found, ...(messages ? { warnings: messages } : {}) }, run.stderr !== "" && found.length === 0);
  }
  const path = resolvePath(args.path, { cwd: at.cwd, home: at.home });
  const entry = await new ShellFs(shared.mounts, at.workspace).ontology(path);
  if (entry.data) {
    const shown = presentOutput(entry.data, { offset: args.offset });
    return reply({
      workspace: at.workspace,
      ...warnings,
      path: formatPath(entry.path),
      content: shown.stdout,
      encoding: shown.encoding,
      ...(shown.nextOffset === undefined ? {} : { next_offset: shown.nextOffset }),
    });
  }
  const result = entry.entries!.map((s) => entryJson(child(entry.path, s.name), s));
  return reply({ workspace: at.workspace, ...warnings, path: formatPath(entry.path), result });
}

export function registerTools(server: McpServer, services: Services, caller: Caller): void {
  server.registerTool(
    "exec",
    {
      description:
        `${INTRO} ` +
        "Run a command line against the mounted drives, like a shell (ls, cp, grep, dir, Get-ChildItem, cfs ...). The session keeps the current directory and workspace. " +
        `A command stops after ${EXEC_SECONDS}s (exit code 124) and keeps what it already changed. ` +
        `A line that only reads (ls, cat, grep, find, head ...; no cd, no redirect to a file) does not wait for earlier calls and stops after ${READ_EXEC_SECONDS}s with what it found so far; search a narrower folder if it does. ` +
        "If the call itself times out or the connection drops, the server may still have run it: check the result before running it again.",
      inputSchema: {
        command: z.string(),
        shell: z.enum(["auto", "posix", "cmd", "powershell"]).optional(),
        cwd: z.string().optional().describe("Start directory. Defaults to the session's."),
        workspace: WORKSPACE,
        stdin: z.string().optional(),
        offset: z.number().int().min(0).optional().describe("Byte offset into stdout when an earlier result was truncated. The command runs again."),
      },
    },
    (args) => guarded(services, caller, args.workspace, () => runExec(services, caller, args)),
  );

  for (const [name, tool] of Object.entries(FS_TOOLS)) {
    server.registerTool(name, { description: tool.description, inputSchema: { ...tool.input, workspace: WORKSPACE } }, (args: Args) =>
      guarded(services, caller, args.workspace, () => runFs(services, caller, tool, args)),
    );
  }

  server.registerTool(
    "fs_ontology",
    {
      description:
        "Read `_context-protocol` (read only). Without path lists the drives that have one. Use it for ontology decisions, not to show files to people.",
      inputSchema: {
        path: z.string().optional().describe("For example `G:/` or `G:/SCHEMA.md`."),
        offset: z.number().int().min(0).optional(),
        workspace: WORKSPACE,
      },
      annotations: { readOnlyHint: true },
    },
    (args) => guarded(services, caller, args.workspace, () => runOntology(services, caller, args)),
  );
}
