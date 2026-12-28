// Blob 스토어의 좁은 인터페이스와 ifMatch 갱신 반복. Vercel 구현은 vercel.ts, 시험용 가짜는 memory.ts 다.

export interface Stored {
  text: string;
  etag: string;
}

export interface BlobStore {
  /** 캐시를 거치지 않은 지금 내용. 없으면 null. */
  get(path: string): Promise<Stored | null>;
  /**
   * ifMatch 가 etag 면 그 판일 때만 덮어쓰고, null 이면 없을 때만 만든다.
   * 조건이 어긋나면 PreconditionFailed 를 던진다.
   */
  put(path: string, text: string, ifMatch: string | null): Promise<void>;
}

export class PreconditionFailed extends Error {
  constructor(path: string) {
    super(`blob changed: ${path}`);
    this.name = "PreconditionFailed";
  }
}

const ATTEMPTS = 40;

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function readJson<T>(store: BlobStore, path: string): Promise<T | undefined> {
  const stored = await store.get(path);
  return stored ? (JSON.parse(stored.text) as T) : undefined;
}

/**
 * 읽고, 바꾸고, ifMatch 로 쓴다. 그 사이에 바뀌었으면 다시 읽어 change 를 다시 부른다.
 * change 가 value 를 주지 않으면 쓰지 않는다.
 */
export async function updateJson<T, R>(
  store: BlobStore,
  path: string,
  change: (current: T | undefined) => { value?: T; result: R },
): Promise<R> {
  for (let attempt = 0; ; attempt++) {
    const stored = await store.get(path);
    const { value, result } = change(stored ? (JSON.parse(stored.text) as T) : undefined);
    if (value === undefined) return result;
    try {
      await store.put(path, JSON.stringify(value), stored?.etag ?? null);
      return result;
    } catch (error) {
      if (!(error instanceof PreconditionFailed) || attempt + 1 >= ATTEMPTS) throw error;
      await sleep(Math.random() * Math.min(200, 5 * 2 ** attempt));
    }
  }
}

/** 블롭 경로의 한 마디로 쓸 수 있는 값인지 확인한다. */
export function segment(value: string): string {
  if (value === "" || value === "." || value === ".." || /[/\\\0]/.test(value)) {
    throw new Error(`invalid blob path segment: ${JSON.stringify(value)}`);
  }
  return value;
}
