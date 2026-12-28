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

type Pending = { state: MountState; consent: Consent; exp: number };

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

function page(c: Context, title: string, body: string, status: 200 | 400 | 403 | 500 = 200) {
  c.header("Cache-Control", "no-store");
  c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
  c.header("Referrer-Policy", "no-referrer");
  return c.html(
    `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title><body style="font-family:system-ui;max-width:560px;margin:60px auto;line-height:1.6"><h2>${escapeHtml(title)}</h2>${body}</body>`,
    status,
  );
}

const failed = (c: Context, message: string, status: 400 | 403 | 500 = 400) =>
  page(c, "Drive was not connected", `<p>${escapeHtml(message)}</p>`, status);

export function mountRoutes(service: MountService): Hono {
  const app = new Hono();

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

  app.get("/:service/callback", async (c) => {
    const q = c.req.query();
    const state = service.openState(c.req.param("service"), q.state);
    if (!state) return failed(c, "This link is invalid or expired. Run the mount command again.");
    if (q.error) return failed(c, `Sign-in was not completed: ${q.error}`);
    if (!q.code) return failed(c, "The sign-in returned no code.");
    let consent: Consent;
    try {
      consent = await service.exchange(state, q.code);
    } catch (error) {
      if (!isVfsError(error)) throw error;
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
  });

  app.post("/confirm", async (c) => {
    const form = await c.req.parseBody();
    const pending = unseal<Pending>("mpending", typeof form.pending === "string" ? form.pending : undefined);
    if (!pending || pending.exp < nowSec()) return failed(c, "This confirmation expired. Run the mount command again.");
    return finish(c, pending.state, pending.consent);
  });

  return app;
}
