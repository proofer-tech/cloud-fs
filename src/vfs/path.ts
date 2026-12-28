import { VfsError, type Dialect } from "./errors.js";
import { nfc } from "./names.js";

export interface CfsPath {
  /** `cfs://<워크스페이스>/...` 로 적었거나 cwd 에서 물려받은 워크스페이스. 없으면 현재 워크스페이스다. */
  workspace?: string;
  /** 드라이브 문자(대문자)나 이름 드라이브. null 이면 마운트 목록을 보여주는 가상 루트다. */
  drive: string | null;
  /** 마운트 루트 아래의 이름들(NFC). */
  segments: string[];
  /** 끝에 구분자를 적었으면 폴더여야 한다. */
  trailingSlash: boolean;
}

export interface ResolveContext {
  cwd?: CfsPath;
  /** `~` 가 가리키는 기본 마운트 루트. */
  home?: CfsPath;
  /** 생략하면 posix 로 읽는다. */
  dialect?: Dialect;
  /** cmd 의 드라이브별 현재 위치(`G:파일` 을 풀 때 쓴다). */
  driveCwd?: (drive: string) => string[] | undefined;
}

export const VIRTUAL_ROOT: CfsPath = { drive: null, segments: [], trailingSlash: false };

// 한 글자면 드라이브 문자, 두 글자 이상이면 이름 드라이브다. 이름 드라이브는 `team:` 뒤가
// 끝이거나 구분자일 때만 알아본다(`회의: 정리.md` 같은 파일 이름과 구별한다).
const LETTER_PREFIX = /^([A-Za-z]):(.*)$/s;
const NAMED_PREFIX = /^([\p{L}\p{N}_-]{2,}):($|[/\\].*$)/su;

export function normalizeDrive(drive: string): string {
  return drive.length === 1 ? drive.toUpperCase() : nfc(drive);
}

/** `..` 는 base 보다 위로 올라가지 않는다. */
function walk(base: string[], rest: string[]): string[] {
  const out = [...base];
  for (const part of rest) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(nfc(part));
  }
  return out;
}

export function resolvePath(input: string, context: ResolveContext = {}): CfsPath {
  if (input === "" || input.includes("\0")) throw new VfsError("ENOENT", input);

  const dialect = context.dialect ?? "posix";
  const windows = dialect !== "posix";
  const cwd = context.cwd ?? VIRTUAL_ROOT;
  const trailingSlash = (windows ? /[/\\]$/ : /\/$/).test(input);

  const make = (drive: string | null, segments: string[], workspace?: string): CfsPath => ({
    ...(workspace === undefined ? {} : { workspace }),
    drive: drive === null ? null : normalizeDrive(drive),
    segments,
    trailingSlash,
  });
  // 가상 루트를 첫 마디로 보는 posix 식 해석. 드라이브 위로 올라가면 `/` 다.
  const fromVirtualRoot = (parts: string[], workspace?: string): CfsPath => {
    const [drive, ...segments] = walk([], parts);
    return make(drive ?? null, segments, workspace);
  };

  // 1. cfs://G/..., cfs://team:/..., cfs://<워크스페이스>/G/...
  const uri = /^cfs:\/\/(.*)$/is.exec(input);
  if (uri) {
    const parts = uri[1]!.split("/").filter((p) => p !== "");
    const first = parts.shift();
    if (first === undefined) return make(null, []);
    const single = /^([A-Za-z]):?$/.exec(first) ?? /^([^:]+):$/.exec(first);
    if (single) return make(single[1]!, walk([], parts));
    const workspace = nfc(first);
    const second = parts.shift();
    if (second === undefined) return make(null, [], workspace);
    return make(second.replace(/:$/, ""), walk([], parts), workspace);
  }

  // 2. G:\..., G:/..., G:, G:파일, team:/...
  const prefixed = LETTER_PREFIX.exec(input) ?? NAMED_PREFIX.exec(input);
  if (prefixed) {
    const drive = normalizeDrive(prefixed[1]!);
    const rest = prefixed[2]!;
    const parts = rest.split(/[/\\]/);
    const absolute = /^[/\\]/.test(rest);
    const base = absolute ? [] : (context.driveCwd?.(drive) ?? (cwd.drive === drive ? cwd.segments : []));
    return make(drive, walk(base, parts), cwd.workspace);
  }

  // 3. /, /g/..., /mnt/g/...
  if (input.startsWith("/")) {
    let parts = input.split(windows ? /[/\\]/ : "/").filter((p) => p !== "");
    if (parts[0] === "mnt") parts = parts.slice(1);
    return fromVirtualRoot(parts, cwd.workspace);
  }

  const split = (text: string) => text.split(windows ? /[/\\]/ : "/");

  // 4. ~, ~/...
  if (input === "~" || input.startsWith("~/") || (windows && input.startsWith("~\\"))) {
    const home = context.home;
    if (!home) throw new VfsError("ENOENT", input, { detail: "default mount is not set" });
    return make(home.drive, walk(home.segments, split(input.slice(2))), home.workspace);
  }

  // 5. cmd, PowerShell 의 `\...` 는 현재 드라이브의 루트다.
  if (windows && input.startsWith("\\")) return make(cwd.drive, walk([], split(input)), cwd.workspace);

  // 6. 상대 경로
  if (cwd.drive === null) return fromVirtualRoot(split(input), cwd.workspace);
  if (windows) return make(cwd.drive, walk(cwd.segments, split(input)), cwd.workspace);
  return fromVirtualRoot([cwd.drive, ...cwd.segments, ...split(input)], cwd.workspace);
}

/** 정본은 `G:/a/b` 다. cmd 와 PowerShell 에는 역슬래시로 보인다. */
export function formatPath(path: CfsPath, dialect: Dialect = "posix"): string {
  const rest = path.segments.join("/");
  if (path.workspace !== undefined) {
    // 워크스페이스를 밝히는 표기는 URI 라서 방언과 상관없이 슬래시를 쓴다.
    if (path.drive === null) return `cfs://${path.workspace}/`;
    return `cfs://${path.workspace}/${path.drive}/${rest}`;
  }
  const text = path.drive === null ? "/" : `${path.drive}:/${rest}`;
  return dialect === "posix" ? text : text.replaceAll("/", "\\");
}

/** 어댑터에 넘기는 마운트 안 경로. 루트는 `/` 다. */
export function mountPath(path: CfsPath): string {
  return "/" + path.segments.join("/");
}
