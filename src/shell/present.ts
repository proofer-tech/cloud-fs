// exec 의 stdout 을 호출자에게 보일 꼴로 바꾼다. 파이프와 리다이렉트는 바이트 그대로여야 해서
// 명령 안이 아니라 마지막 출력에만 적용한다(MCP 도구가 부른다).

export const DEFAULT_OUTPUT_LIMIT = 100_000;

export interface Presented {
  stdout: string;
  encoding: "utf-8" | "base64";
  /** 전체 바이트 수. */
  size: number;
  /** 잘렸을 때 다음에 넘길 offset. */
  nextOffset?: number;
  /** 잘렸을 때 stderr 에 덧붙일 안내. */
  note?: string;
}

function isText(data: Uint8Array): boolean {
  if (data.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(data);
    return true;
  } catch {
    return false;
  }
}

/** UTF-8 글자 가운데면 그 글자 앞으로 당긴다. */
function boundary(data: Uint8Array, at: number): number {
  while (at > 0 && at < data.length && (data[at]! & 0xc0) === 0x80) at--;
  return at;
}

/** 텍스트가 아니면 base64 로 감싸고, limit 바이트를 넘으면 잘라 다음 범위를 알린다. */
export function presentOutput(data: Uint8Array, options: { offset?: number; limit?: number } = {}): Presented {
  // 글자 하나(4바이트)는 들어가야 다음으로 넘어간다.
  const limit = Math.max(4, options.limit ?? DEFAULT_OUTPUT_LIMIT);
  const text = isText(data);
  let start = Math.min(Math.max(0, options.offset ?? 0), data.length);
  if (text) start = boundary(data, start);
  let end = Math.min(data.length, start + limit);
  if (text) end = boundary(data, end);
  const chunk = Buffer.from(data.subarray(start, end));
  const result: Presented = {
    stdout: chunk.toString(text ? "utf8" : "base64"),
    encoding: text ? "utf-8" : "base64",
    size: data.length,
  };
  if (end < data.length) {
    result.nextOffset = end;
    result.note = `cfs: output truncated: bytes ${start}-${end - 1} of ${data.length}; continue with offset=${end}\n`;
  }
  return result;
}
