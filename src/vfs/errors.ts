// errno 이름이 정본이고, 방언별 문구는 출력할 때만 바꾼다.

export type Dialect = "posix" | "cmd" | "powershell";

interface Messages {
  posix: string;
  cmd: string;
  /** `{path}` 자리에 방언 표기로 바꾼 경로가 들어간다. */
  powershell: string;
}

const MESSAGES = {
  ENOENT: {
    posix: "No such file or directory",
    cmd: "The system cannot find the file specified.",
    powershell: "Cannot find path '{path}' because it does not exist.",
  },
  EEXIST: {
    posix: "File exists",
    cmd: "A subdirectory or file already exists.",
    powershell: "An item with the specified name {path} already exists.",
  },
  ENOTDIR: {
    posix: "Not a directory",
    cmd: "The directory name is invalid.",
    powershell: "Cannot find path '{path}' because it is not a directory.",
  },
  EISDIR: {
    posix: "Is a directory",
    cmd: "Access is denied.",
    powershell: "Unable to get content because it is a directory: '{path}'.",
  },
  ENOTEMPTY: {
    posix: "Directory not empty",
    cmd: "The directory is not empty.",
    powershell: "Directory {path} cannot be removed because it is not empty.",
  },
  EACCES: {
    posix: "Permission denied",
    cmd: "Access is denied.",
    powershell: "Access to the path '{path}' is denied.",
  },
  EPERM: {
    posix: "Operation not permitted",
    cmd: "Access is denied.",
    powershell: "Access to the path '{path}' is denied.",
  },
  EROFS: {
    posix: "Read-only file system",
    cmd: "The media is write protected.",
    powershell: "The media is write protected: '{path}'.",
  },
  EXDEV: {
    posix: "Invalid cross-device link",
    cmd: "The system cannot move the file to a different disk drive.",
    powershell: "Source and destination path must have identical roots: '{path}'.",
  },
  EINVAL: {
    posix: "Invalid argument",
    cmd: "The filename, directory name, or volume label syntax is incorrect.",
    powershell: "The path '{path}' is not of a legal form.",
  },
  EAMBIGUOUS: {
    posix: "Ambiguous name",
    cmd: "More than one file matches the specified name.",
    powershell: "The path '{path}' resolved to multiple items.",
  },
  ENOTSUP: {
    posix: "Operation not supported",
    cmd: "The request is not supported.",
    powershell: "The operation is not supported: '{path}'.",
  },
  EIO: {
    posix: "Input/output error",
    cmd: "The request could not be performed because of an I/O device error.",
    powershell: "An I/O error occurred while accessing '{path}'.",
  },
  EQUOTA: {
    posix: "Disk quota exceeded",
    cmd: "There is not enough space on the disk.",
    powershell: "There is not enough space on the disk: '{path}'.",
  },
} satisfies Record<string, Messages>;

export type Errno = keyof typeof MESSAGES;

/** EAMBIGUOUS 일 때 고를 수 있는 후보. */
export interface Candidate {
  name: string;
  id: string;
}

export interface VfsErrorOptions {
  /** 서비스 원문이나 덧붙일 안내. 모든 방언에서 그대로 보인다. */
  detail?: string;
  candidates?: Candidate[];
  cause?: unknown;
}

export class VfsError extends Error {
  readonly code: Errno;
  /** 정본 표기(`G:/a`)나 마운트 안 경로(`/a`). */
  readonly path: string;
  readonly detail?: string;
  readonly candidates?: Candidate[];

  constructor(code: Errno, path: string, options: VfsErrorOptions = {}) {
    super(`${code}: ${MESSAGES[code].posix}, '${path}'${options.detail ? ` (${options.detail})` : ""}`, {
      cause: options.cause,
    });
    this.name = "VfsError";
    this.code = code;
    this.path = path;
    this.detail = options.detail;
    this.candidates = options.candidates;
  }
}

export function isVfsError(error: unknown, code?: Errno): error is VfsError {
  return error instanceof VfsError && (code === undefined || error.code === code);
}

export interface ErrorText {
  /** 줄바꿈으로 끝나는 stderr 문구. */
  stderr: string;
  exitCode: number;
}

export interface ErrorTextOptions {
  /** 사용자가 부른 명령 이름(`cat`, `Get-Content`). */
  command?: string;
  /** 화면에 보일 경로. 없으면 에러의 경로를 쓴다. */
  path?: string;
}

/** 명령마다 다른 종료 값(`ls` 의 2 등)은 명령 구현이 덮어쓴다. */
export function errorText(error: VfsError, dialect: Dialect, options: ErrorTextOptions = {}): ErrorText {
  const raw = options.path ?? error.path;
  const path = dialect !== "posix" && /^([A-Za-z]:|\/)/.test(raw) ? raw.replaceAll("/", "\\") : raw;
  const message = MESSAGES[error.code];
  const prefix = options.command ? `${options.command}: ` : "";

  let line: string;
  if (dialect === "posix") line = `${prefix}${path}: ${message.posix}`;
  else if (dialect === "cmd") line = message.cmd;
  else line = `${prefix}${message.powershell.replace("{path}", () => path)}`;

  const extra: string[] = [];
  if (error.detail) extra.push(error.detail);
  if (error.candidates) {
    for (const c of error.candidates) extra.push(`  ${c.name}~${c.id.slice(0, 8)}  (id ${c.id})`);
  }
  return { stderr: [line, ...extra].join("\n") + "\n", exitCode: 1 };
}
