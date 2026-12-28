// 명령의 표준 입출력. 파이프는 동시에 돌리지 않고 앞 명령의 출력을 모아 다음 명령에 넘긴다.

const encoder = new TextEncoder();

export class Output {
  private chunks: Uint8Array[] = [];

  write(data: string | Uint8Array): void {
    const bytes = typeof data === "string" ? encoder.encode(data) : data.slice();
    if (bytes.length > 0) this.chunks.push(bytes);
  }

  bytes(): Uint8Array {
    return concat(this.chunks);
  }
}

/** 한 번 읽으면 비워진다. `a; b` 에서 앞 명령이 읽은 입력을 뒤 명령이 다시 받지 않는다. */
export class Input {
  constructor(private data: Uint8Array = new Uint8Array()) {}

  read(): Uint8Array {
    const data = this.data;
    this.data = new Uint8Array();
    return data;
  }
}

export function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}
