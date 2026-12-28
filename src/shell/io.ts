// 명령의 표준 입출력. 파이프는 동시에 돌리지 않고 앞 명령의 출력을 모아 다음 명령에 넘긴다.

import { formatObjects, type PsObject } from "./objects.js";

const encoder = new TextEncoder();

export class Output {
  private items: (Uint8Array | PsObject)[] = [];
  private single?: Uint8Array;

  write(data: string | Uint8Array): void {
    const bytes = typeof data === "string" ? encoder.encode(data) : data.slice();
    if (bytes.length === 0) return;
    this.items.push(bytes);
    this.single = undefined;
  }

  /**
   * PowerShell 의 문자열 하나. 안에 줄바꿈이 있어도 여러 줄로 나누지 않는 값이다. shown 은 화면과 파일에
   * 보일 글자이고, 생략하면 줄바꿈을 붙인다.
   */
  writeString(value: string | Uint8Array, shown?: Uint8Array): void {
    const first = this.items.length === 0;
    const bytes = typeof value === "string" ? encoder.encode(value) : value;
    this.write(shown ?? concat([bytes, encoder.encode("\n")]));
    if (first) this.single = bytes;
  }

  /** 문자열 하나만 썼을 때의 그 값. */
  string(): Uint8Array | undefined {
    return this.single;
  }

  get empty(): boolean {
    return this.items.length === 0;
  }

  /** PowerShell 명령의 출력. 다음 명령은 객체로 받고, 파일과 화면에는 표로 보인다. */
  writeObject(object: PsObject): void {
    this.items.push(object);
    this.single = undefined;
  }

  bytes(): Uint8Array {
    const chunks: Uint8Array[] = [];
    let run: PsObject[] = [];
    const flush = () => {
      if (run.length > 0) chunks.push(encoder.encode(formatObjects(run)));
      run = [];
    };
    for (const item of this.items) {
      if (item instanceof Uint8Array) {
        flush();
        chunks.push(item);
      } else run.push(item);
    }
    flush();
    return concat(chunks);
  }

  /** 객체만 썼을 때의 객체 목록. 아무것도 안 썼으면 빈 목록, 글자가 섞였으면 undefined. */
  objects(): PsObject[] | undefined {
    const all = this.items.every((item): item is PsObject => !(item instanceof Uint8Array));
    return all ? (this.items as PsObject[]) : undefined;
  }
}

/** 한 번 읽으면 비워진다. `a; b` 에서 앞 명령이 읽은 입력을 뒤 명령이 다시 받지 않는다. */
export class Input {
  private source: Uint8Array | Output;

  /** 파이프, `<`, exec 의 stdin 처럼 입력을 실제로 받았는지. */
  readonly given: boolean;

  constructor(source?: Uint8Array | Output) {
    this.given = source !== undefined;
    this.source = source ?? new Uint8Array();
  }

  read(): Uint8Array {
    const source = this.source;
    this.source = new Uint8Array();
    return source instanceof Output ? source.bytes() : source;
  }

  /** 앞 명령이 문자열 하나만 넘겼으면 그 값. 아니면 undefined 이고 입력은 남는다. */
  readString(): Uint8Array | undefined {
    const value = this.source instanceof Output ? this.source.string() : undefined;
    if (value) this.source = new Uint8Array();
    return value;
  }

  /** 앞 명령이 객체를 넘겼으면 그 목록(걸러져 0개일 수 있다). 아니면 undefined 이고 입력은 남는다. */
  readObjects(): PsObject[] | undefined {
    const objects = this.source instanceof Output ? this.source.objects() : undefined;
    if (objects) this.source = new Uint8Array();
    return objects;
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
