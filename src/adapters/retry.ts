// 서비스가 잠시 거절한 읽기를 다시 보낸다. 바꾸는 요청은 두 번 실행될 수 있어 다시 보내지 않는다.

const ATTEMPTS = 4;
/** `Retry-After` 가 길어도 이보다 오래 기다리지 않는다. */
const MAX_WAIT_MS = 10_000;

export async function retrying(send: () => Promise<Response>, method = "GET"): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    const res = await send();
    if (method !== "GET" || attempt >= ATTEMPTS || (res.status !== 429 && res.status !== 503)) return res;
    const after = Number(res.headers.get("retry-after") ?? NaN);
    const wait = Number.isFinite(after) ? after * 1000 : 250 * 2 ** attempt;
    await res.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, Math.min(wait, MAX_WAIT_MS)));
  }
}
