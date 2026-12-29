// `스펙/인터페이스.md` 의 기본 연산 표. 어댑터 하나가 마운트 하나를 구현한다.
// 경로는 마운트 루트 기준의 `/a/b` 꼴이고 루트는 `/` 다. 실패는 VfsError 로 던진다.
// 중간 마디의 링크는 따라간다. 마지막 마디가 링크면 read, write, create, copy 는 대상을 다루고
// stat, rename, unlink, readlink 는 링크 자체를 다룬다.

export type FileKind = "file" | "dir" | "symlink" | "native";

export interface Stat {
  /** 서비스에 저장된 이름(대소문자 보존). 마운트 루트는 빈 문자열이다. */
  name: string;
  kind: FileKind;
  /** 서비스가 크기를 주지 않으면(네이티브 문서, 폴더) 0 이다. */
  size: number;
  /** ISO 8601 */
  mtime: string;
  /** ISO 8601 */
  ctime: string;
  /** write 의 ifVersion 에 그대로 넣는 값. */
  version: string;
  hash?: { algorithm: "md5" | "sha1" | "sha256" | "quickxor"; value: string };
  readOnly: boolean;
  id: string;
  webUrl?: string;
}

export interface WriteResult {
  /** 실제로 쓴 파일. 충돌이면 복사본이다. */
  stat: Stat;
  /** 원본을 두고 복사본에 썼을 때만 있다. */
  conflict?: { path: string; copyPath: string };
}

export interface RequiredOps {
  stat(path: string): Promise<Stat>;
  readdir(path: string): Promise<Stat[]>;
  read(path: string, offset?: number, length?: number): Promise<Uint8Array>;
  /**
   * 통째로 쓴다. 파일이 없으면 만든다. ifVersion 이 현재 판과 다르면 원본을 두고
   * `이름 (1)` 복사본에 쓴다.
   */
  write(path: string, bytes: Uint8Array, ifVersion?: string): Promise<WriteResult>;
  /**
   * exclusive 면 이미 있을 때 EEXIST. 아니면 bytes 를 준 경우에만 덮어쓰고,
   * 안 준 경우에는 있는 파일을 그대로 둔다.
   */
  create(path: string, bytes: Uint8Array | undefined, exclusive: boolean): Promise<Stat>;
  mkdir(path: string): Promise<Stat>;
  /** 같은 마운트 안에서만. 마운트 사이의 EXDEV 는 부르는 쪽이 판단한다. */
  rename(from: string, to: string, replace?: boolean): Promise<void>;
  /** 휴지통으로 보낸다. batch 는 폴더를 통째로 지울 때 함께 지우는 항목을 묶는 값이다. */
  unlink(path: string, batch?: string): Promise<void>;
  /** 빈 폴더를 휴지통으로 보낸다. */
  rmdir(path: string, batch?: string): Promise<void>;
}

export interface SearchHit {
  path: string;
  stat: Stat;
}

export interface TrashEntry {
  /** restore 에 넣는 값. */
  id: string;
  name: string;
  originalPath?: string;
  trashedAt?: string;
  /** 폴더인지. 서비스가 알려 줄 때만 있다. */
  folder?: boolean;
}

/** 복원 결과. */
export interface Restored extends Stat {
  /** 폴더와 함께 지웠는데 되돌리지 못한 항목. 상위 폴더가 먼저 온다. */
  remaining?: (TrashEntry & { reason: string })[];
  /** hide_private 라서 remaining 에서 뺀 항목이 있다. */
  hiddenRemaining?: boolean;
}

export interface Version {
  id: string;
  mtime: string;
  size: number;
}

export interface Change {
  id: string;
  /** 지워진 항목은 경로를 모를 수 있다. */
  path?: string;
  removed: boolean;
  time: string;
}

export interface Quota {
  used: number;
  /** 한도가 없거나 서비스가 알려 주지 않으면 비운다. */
  total?: number;
}

export interface OptionalOps {
  /** 파일 하나를 서버 쪽에서 복사한다. 대상이 있으면 EEXIST. */
  copy(from: string, to: string): Promise<Stat>;
  symlink(target: string, path: string): Promise<Stat>;
  readlink(path: string): Promise<string>;
  utimens(path: string, mtime: string): Promise<void>;
  search(root: string, text: string): Promise<SearchHit[]>;
  /** 네이티브 문서를 지정한 형식(md, docx, pdf, csv)으로 받는다. */
  export(path: string, format: string): Promise<Uint8Array>;
  trash_list(): Promise<TrashEntry[]>;
  restore(id: string): Promise<Restored>;
  versions(path: string): Promise<Version[]>;
  /** cursor 를 생략하면 지금 위치의 cursor 만 돌려준다. */
  changes(cursor?: string): Promise<{ changes: Change[]; cursor: string }>;
  quota(): Promise<Quota>;
}

export interface TextResult {
  text: string;
  /** 텍스트를 얻은 방법(`extract docx`). */
  via: string;
  /** 빠지거나 잘린 것이 있을 때의 안내. */
  note?: string;
}

export interface UploadTarget {
  /** 가진 사람은 로그인 없이 이 파일의 내용을 올릴 수 있다. */
  url: string;
  method: "PUT";
  contentType: string;
  /** PUT 에 반드시 실어야 하는 헤더. */
  headers?: Record<string, string>;
  /** 한 번의 PUT 으로 끝나지 않을 때의 안내. */
  note?: string;
}

/** `cfs text`, `cfs url`, `cfs upload-url` 이 쓰는 연산. 서비스마다 방법이 달라 어댑터가 구현한다. */
export interface ServiceOps {
  /** PDF, docx, xlsx, pptx, hwpx 와 네이티브 문서의 텍스트. 그 밖의 파일은 EINVAL. */
  text(path: string): Promise<TextResult>;
  /** 웹에서 여는 주소. 링크면 대상의 주소다. */
  url(path: string): Promise<string>;
  /** 큰 파일을 직접 올릴 주소. 파일이 있으면 내용을 바꾸고 없으면 만든다. size 는 알 때만 준다. */
  upload_url(path: string, size?: number): Promise<UploadTarget>;
}

/** 선택 연산이 없는지는 `fs.copy === undefined` 처럼 확인한다. */
export type FileSystemOps = RequiredOps & Partial<OptionalOps & ServiceOps>;
