// 서비스 동의 콜백. 링크의 state 에 든 사용자의 마운트 표에 행을 만든다.
//
// 링크를 만든 사람과 동의하는 사람이 같다는 보장이 없다. 남에게 링크를 보내 그 사람의 드라이브를
// 내 표에 붙이지 못하게, 동의한 계정이 로그인 이메일과 다르면 어느 cloud-fs 사용자에게 붙는지
// 보여 주고 한 번 더 누르게 한다.

import { Hono, type Context } from "hono";
import type { MountState } from "../mounts/context.js";
import type { Consent } from "../mounts/provider.js";
import type { Completed, MountService } from "../mounts/service.js";
import { isVfsError } from "../vfs/errors.js";
import { nowSec, seal, unseal } from "./crypto.js";

const CONFIRM_TTL = 600;
const CODE_LIMIT = 100;
const DESCRIPTION_LIMIT = 500;

type Pending = { state: MountState; consent: Consent; exp: number };

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

function page(c: Context, title: string, body: string, status: 200 | 400 | 403 | 409 | 500 = 200) {
  c.header("Cache-Control", "no-store");
  c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
  c.header("Referrer-Policy", "no-referrer");
  return c.html(
    `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title><body style="font-family:system-ui;max-width:560px;margin:60px auto;line-height:1.6"><h2>${escapeHtml(title)}</h2>${body}</body>`,
    status,
  );
}

const failed = (c: Context, message: string, status: 400 | 403 | 500 = 400) =>
  page(
    c,
    "Drive was not connected",
    `<p>${escapeHtml(message)}</p><p>Run the mount command again, or the command that gave you this link, to get a new link.</p>`,
    status,
  );

/** 동의나 Connect 버튼을 두 번 누르면 같은 요청이 두 번 오고, 브라우저에는 둘째 응답만 남는다. */
const duplicate = (c: Context) =>
  page(
    c,
    "This link was already used",
    `<p>An earlier response for this link is being processed or is already finished, so this one was ignored. This happens when a button is clicked twice.</p>
<p>Run <code>mount</code> to see whether the drive is connected. If it is not, run the mount command again to get a new link.</p>`,
    409,
  );

/** 서비스가 보낸 글을 한 줄로 만들고 길이를 제한한다. */
function clip(text: string, limit: number): string {
  const chars = [...text.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ").trim()];
  return chars.length > limit ? `${chars.slice(0, limit).join("")}...` : chars.join("");
}

/** 콜백 실패를 로그에 남긴다. 설명에 code 나 state 가 섞여 와도 지운다. */
function logFailure(q: Record<string, string>, details: Record<string, string | boolean>) {
  const hide = (text: string) =>
    [q.code, q.state].reduce<string>((left, secret) => (secret ? left.replaceAll(secret, "[redacted]") : left), text);
  const entries = Object.entries(details).map(([key, value]) => [
    key,
    typeof value === "string" ? clip(hide(value), key === "error" ? CODE_LIMIT : DESCRIPTION_LIMIT) : value,
  ]);
  console.error(`mount callback failed ${JSON.stringify(Object.fromEntries(entries))}`);
}

export function mountRoutes(service: MountService): Hono {
  const app = new Hono();

  /** 같은 값으로 겹쳐 온 요청은 하나만 처리한다. 실패하면 만료 전까지 다시 쓸 수 있게 되돌린다. */
  const once = async (c: Context, state: MountState, raw: string, exp: number, work: () => Promise<Response>) => {
    // 처리하는 동안 둘째 요청이 올 수 있어 시작하기 전에 기록한다.
    if (!(await service.claim(state, raw, exp))) return duplicate(c);
    let res: Response | undefined;
    try {
      res = await work();
      return res;
    } finally {
      if (!res?.ok) await service.release(state, raw);
    }
  };

  const finish = async (c: Context, state: MountState, consent: Consent) => {
    let done: Completed;
    try {
      done = await service.complete(state, consent);
    } catch (error) {
      if (!isVfsError(error)) throw error;
      return failed(c, error.message, error.code === "EACCES" ? 403 : 400);
    }
    const where = done.team ? `team ${done.team}` : "your personal workspace";
    return page(
      c,
      "Drive connected",
      `<p>${escapeHtml(done.account)} is mounted as <b>${escapeHtml(done.drive)}:</b> (${escapeHtml(done.rootName)}) in ${escapeHtml(where)}.</p><p>You can close this window.</p>`,
    );
  };

  /** 코드를 교환하고, 같은 계정이면 바로 마운트하고 다른 계정이면 확인을 받는다. */
  const accept = async (c: Context, state: MountState, q: Record<string, string>): Promise<Response> => {
    let consent: Consent;
    try {
      consent = await service.exchange(state, q.code!);
    } catch (error) {
      if (!isVfsError(error)) throw error;
      logFailure(q, { service: state.service, error: error.code, description: error.message, validState: true });
      return failed(c, error.message);
    }
    if (consent.email.toLowerCase() === state.email.toLowerCase()) return finish(c, state, consent);

    const pending = seal("mpending", { state, consent, exp: nowSec() + CONFIRM_TTL } satisfies Pending);
    const target = state.team ? ` (team ${state.team})` : "";
    return page(
      c,
      "Confirm drive access",
      `<p>This gives the cloud-fs user <b>${escapeHtml(state.email)}</b>${escapeHtml(target)} access to the drive of <b>${escapeHtml(consent.email)}</b>.</p>
<p>If you did not start this yourself as ${escapeHtml(state.email)}, close this window.</p>
<form method="post" action="/mount/confirm"><input type="hidden" name="pending" value="${escapeHtml(pending)}"><button type="submit">Connect</button></form>`,
    );
  };

  app.get("/:service/callback", async (c) => {
    const q = c.req.query();
    const name = c.req.param("service");
    const state = service.openState(name, q.state);
    const description = q.error_description ?? "";
    if (q.error) logFailure(q, { service: name, error: q.error, description, validState: Boolean(state) });
    if (!state) return failed(c, "This link is invalid or expired.");
    if (q.error) {
      if (await service.claimed(state, q.state!)) return duplicate(c);
      const reason = clip(description, DESCRIPTION_LIMIT);
      return failed(c, `Sign-in was not completed: ${clip(q.error, CODE_LIMIT)}${reason && ` - ${reason}`}`);
    }
    if (!q.code) return failed(c, "The sign-in returned no code.");
    return once(c, state, q.state!, state.exp, () => accept(c, state, q));
  });

  app.post("/confirm", async (c) => {
    const form = await c.req.parseBody();
    const raw = typeof form.pending === "string" ? form.pending : "";
    const pending = unseal<Pending>("mpending", raw);
    if (!pending || pending.exp < nowSec()) return failed(c, "This confirmation expired.");
    return once(c, pending.state, raw, pending.exp, () => finish(c, pending.state, pending.consent));
  });

  return app;
}
