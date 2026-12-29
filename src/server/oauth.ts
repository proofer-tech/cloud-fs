// OAuth 2.1 authorization server that sits in front of Google.
//
// Claude (the MCP client) registers with Dynamic Client Registration, sends the
// user to /authorize with PKCE, and swaps the code at /token. This server sends
// the user to Google only to learn who they are (openid, email). Drive access is
// asked for later, per mount. Google's refresh token stays sealed inside ours so
// that a suspended or revoked Google account stops working here too.
//
// Nothing here calls Google's revoke endpoint: revoking drops the user's whole
// grant for this OAuth client, which would also cut off their mounted drives.
import type { Context } from 'hono';
import { nowSec, pkceS256, safeEqual, seal, unseal } from './crypto.js';

export const GOOGLE_SCOPES = ['openid', 'email'];
const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

const CODE_TTL = 300; // seconds an authorization code stays valid
const STATE_TTL = 900; // seconds the user has on Google's consent screen
const ACCESS_TTL = 1800; // our access token; Claude refreshes before it ends
const REFRESH_TTL = 60 * 60 * 24 * 180; // our refresh token lifetime; Google's own token may end sooner

// ---------- config ----------

function env(name: string): string | undefined {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : undefined;
}

function list(name: string): string[] {
  return (env(name) || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function configProblems(): string[] {
  const p: string[] = [];
  if (!env('PUBLIC_BASE_URL')) p.push('PUBLIC_BASE_URL is not set (e.g. https://cloud-fs.proofer.tech)');
  if (!env('GOOGLE_CLIENT_ID')) p.push('GOOGLE_CLIENT_ID is not set');
  if (!env('GOOGLE_CLIENT_SECRET')) p.push('GOOGLE_CLIENT_SECRET is not set');
  if ((env('TOKEN_SECRET')?.length ?? 0) < 32) p.push('TOKEN_SECRET must be set (32 characters or more)');
  if (list('ALLOWED_EMAILS').length === 0 && list('ALLOWED_DOMAINS').length === 0)
    p.push('ALLOWED_EMAILS or ALLOWED_DOMAINS must be set');
  return p;
}

export function baseUrl(c: Context): string {
  const fixed = env('PUBLIC_BASE_URL');
  if (fixed) return fixed.replace(/\/+$/, '');
  const host = c.req.header('x-forwarded-host') || c.req.header('host') || 'localhost';
  const proto = c.req.header('x-forwarded-proto') || (host.startsWith('localhost') || host.startsWith('127.') ? 'http' : 'https');
  return `${proto.split(',')[0].trim()}://${host.split(',')[0].trim()}`;
}

export const resourceUrl = (c: Context) => `${baseUrl(c)}/mcp`;

// With PUBLIC_BASE_URL set, only that host is served, so preview or
// per-deployment URLs cannot act as a second issuer.
export function hostAllowed(c: Context): boolean {
  const fixed = env('PUBLIC_BASE_URL');
  if (!fixed) return true;
  const host = (c.req.header('x-forwarded-host') || c.req.header('host') || '').split(',')[0].trim().toLowerCase();
  return host === new URL(fixed).host.toLowerCase();
}

// Whether an email is on any team roster. Team members may sign in even when
// they are not on the allow lists. The roster store plugs in here.
export type TeamRosterLookup = (email: string) => Promise<boolean>;
let isTeamMember: TeamRosterLookup = async () => false;
export function setTeamRosterLookup(lookup: TeamRosterLookup) {
  isTeamMember = lookup;
}

// `hd` is Google's hosted-domain claim from sign-in. A domain match requires it,
// so a personal Google account on a company address does not pass.
async function emailAllowed(email: string, hd?: string): Promise<boolean> {
  const e = email.toLowerCase();
  if (list('ALLOWED_EMAILS').includes(e)) return true;
  // `*` lets any Google account with a verified email in (checked by the caller).
  if (list('ALLOWED_DOMAINS').includes('*')) return true;
  const domain = e.split('@')[1];
  if (domain && list('ALLOWED_DOMAINS').includes(domain) && hd?.toLowerCase() === domain) return true;
  return isTeamMember(e);
}

// Claude's hosted callback, and Claude Code's loopback callback on any port.
function redirectAllowed(uri: string): boolean {
  const extra = list('ALLOWED_REDIRECT_URIS');
  if (extra.includes(uri.toLowerCase())) return true;
  if (uri === 'https://claude.ai/api/mcp/auth_callback' || uri === 'https://claude.com/api/mcp/auth_callback') return true;
  try {
    const u = new URL(uri);
    return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1') && u.pathname === '/callback' && !u.username && !u.password;
  } catch {
    return false;
  }
}

// A registered loopback URI matches any port, as RFC 8252 7.3 asks.
function redirectMatches(registered: string[], uri: string): boolean {
  if (registered.includes(uri)) return true;
  try {
    const u = new URL(uri);
    if (u.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(u.hostname)) return false;
    return registered.some((r) => {
      try {
        const ru = new URL(r);
        return ru.protocol === 'http:' && ru.hostname === u.hostname && ru.pathname === u.pathname;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

// ---------- metadata ----------

export function protectedResourceMetadata(c: Context) {
  return {
    resource: resourceUrl(c),
    authorization_servers: [baseUrl(c)],
    scopes_supported: ['cfs'],
    bearer_methods_supported: ['header'],
    resource_name: 'cloud file-system (cloud-fs)',
  };
}

export function authServerMetadata(c: Context) {
  const b = baseUrl(c);
  return {
    issuer: b,
    authorization_endpoint: `${b}/authorize`,
    token_endpoint: `${b}/token`,
    registration_endpoint: `${b}/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['cfs', 'offline_access'],
  };
}

export function unauthorized(c: Context, description = 'Sign in with Google to use this server') {
  const meta = `${baseUrl(c)}/.well-known/oauth-protected-resource`;
  const presented = !!c.req.header('authorization');
  c.header('WWW-Authenticate', `Bearer resource_metadata="${meta}"${presented ? `, error="invalid_token", error_description="${description}"` : ''}`);
  return c.json({ error: 'invalid_token', error_description: description }, 401);
}

function oauthError(c: Context, error: string, description: string, status: 400 | 401 = 400) {
  c.header('Cache-Control', 'no-store');
  return c.json({ error, error_description: description }, status);
}

// ---------- dynamic client registration ----------

type ClientPayload = { r: string[]; n?: string; iat: number };

export async function register(c: Context) {
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return oauthError(c, 'invalid_client_metadata', 'Body must be JSON');
  }
  const uris: unknown = body?.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every((u) => typeof u === 'string'))
    return oauthError(c, 'invalid_redirect_uri', 'redirect_uris must be a non-empty list of strings');
  const bad = (uris as string[]).filter((u) => u.length > 300 || !redirectAllowed(u));
  if (bad.length) return oauthError(c, 'invalid_redirect_uri', `Redirect URI not allowed: ${bad.join(', ')}`);
  const payload: ClientPayload = { r: uris as string[], n: typeof body.client_name === 'string' ? body.client_name.slice(0, 100) : undefined, iat: nowSec() };
  const client_id = seal('client', payload);
  c.header('Cache-Control', 'no-store');
  return c.json(
    {
      client_id,
      client_id_issued_at: payload.iat,
      redirect_uris: payload.r,
      client_name: payload.n,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    },
    201,
  );
}

// ---------- authorize: Claude -> here -> Google ----------

type GoogleState = { cid: string; ru: string; st?: string; cc: string; exp: number };

function errorPage(c: Context, message: string, status: 400 | 403 = 400) {
  return c.html(
    `<!doctype html><meta charset="utf-8"><title>Sign-in error</title><body style="font-family:system-ui;max-width:560px;margin:60px auto;line-height:1.6"><h2>Sign-in did not finish</h2><p>${escapeHtml(message)}</p></body>`,
    status,
  );
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
}

export function authorize(c: Context) {
  const problems = configProblems();
  if (problems.length) return errorPage(c, `Server is not configured: ${problems.join('; ')}`);
  const q = c.req.query();
  const client = unseal<ClientPayload>('client', q.client_id);
  if (!client) return errorPage(c, 'Unknown client. Remove the connector in Claude and add it again.');
  const ru = q.redirect_uri;
  if (!ru || !redirectAllowed(ru) || !redirectMatches(client.r, ru)) return errorPage(c, 'redirect_uri does not match the registered client.');
  const back = (params: Record<string, string>) => {
    const u = new URL(ru);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    if (q.state) u.searchParams.set('state', q.state);
    return c.redirect(u.toString(), 302);
  };
  if (q.response_type !== 'code') return back({ error: 'unsupported_response_type' });
  if (!q.code_challenge || q.code_challenge_method !== 'S256')
    return back({ error: 'invalid_request', error_description: 'PKCE with S256 is required' });
  if (q.resource && q.resource.replace(/\/+$/, '') !== resourceUrl(c))
    return back({ error: 'invalid_target', error_description: 'Unknown resource' });

  const state: GoogleState = { cid: q.client_id, ru, st: q.state, cc: q.code_challenge, exp: nowSec() + STATE_TTL };
  const g = new URL(GOOGLE_AUTH_URL);
  g.searchParams.set('client_id', env('GOOGLE_CLIENT_ID')!);
  g.searchParams.set('redirect_uri', `${baseUrl(c)}/oauth/google/callback`);
  g.searchParams.set('response_type', 'code');
  g.searchParams.set('scope', GOOGLE_SCOPES.join(' '));
  g.searchParams.set('access_type', 'offline');
  g.searchParams.set('prompt', 'consent');
  g.searchParams.set('state', seal('gstate', state));
  // No `hd` hint: team members from other domains must be able to pick their account.
  return c.redirect(g.toString(), 302);
}

// ---------- Google callback: Google -> here -> Claude ----------

export type Identity = { sub: string; em: string; hd?: string };
type CodePayload = Identity & { cid: string; ru: string; cc: string; grt: string; exp: number; aud: string };

function decodeIdToken(idToken: string | undefined): { sub?: string; email?: string; email_verified?: boolean; hd?: string } {
  // The ID token comes straight from Google's token endpoint over TLS, so OIDC
  // Core 3.1.3.7 lets us read it without checking the signature.
  if (!idToken) return {};
  try {
    return JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8'));
  } catch {
    return {};
  }
}

export async function googleCallback(c: Context) {
  const q = c.req.query();
  const st = unseal<GoogleState>('gstate', q.state);
  if (!st || st.exp < nowSec()) return errorPage(c, 'This sign-in link expired. Start the connection again from Claude.');
  const back = (params: Record<string, string>) => {
    const u = new URL(st.ru);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    if (st.st) u.searchParams.set('state', st.st);
    return c.redirect(u.toString(), 302);
  };
  if (q.error) return back({ error: 'access_denied', error_description: `Google: ${q.error}` });
  if (!q.code) return back({ error: 'server_error', error_description: 'Google returned no code' });

  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: q.code,
      client_id: env('GOOGLE_CLIENT_ID')!,
      client_secret: env('GOOGLE_CLIENT_SECRET')!,
      redirect_uri: `${baseUrl(c)}/oauth/google/callback`,
      grant_type: 'authorization_code',
    }),
  });
  const tok: any = await res.json().catch(() => ({}));
  if (!res.ok || !tok.access_token) return back({ error: 'server_error', error_description: `Google token exchange failed: ${tok.error || res.status}` });

  const id = decodeIdToken(tok.id_token);
  if (!id.sub || !id.email || id.email_verified !== true || !(await emailAllowed(id.email, id.hd))) {
    return back({ error: 'access_denied', error_description: 'This Google account is not allowed on this server' });
  }
  if (!tok.refresh_token) {
    return back({ error: 'server_error', error_description: 'Google returned no refresh token' });
  }
  const code: CodePayload = {
    cid: st.cid,
    ru: st.ru,
    cc: st.cc,
    grt: tok.refresh_token,
    sub: id.sub,
    em: id.email,
    hd: id.hd,
    exp: nowSec() + CODE_TTL,
    aud: resourceUrl(c),
  };
  return back({ code: seal('code', code) });
}

// ---------- token endpoint ----------

export type AccessPayload = Identity & { exp: number; aud: string };
type RefreshPayload = Identity & { grt: string; cid: string; exp: number; aud: string };

function issueTokens(c: Context, { sub, em, hd }: Identity, grt: string, cid: string) {
  const aud = resourceUrl(c);
  const access_token = seal('at', { sub, em, hd, exp: nowSec() + ACCESS_TTL, aud } satisfies AccessPayload);
  const refresh_token = seal('rt', { sub, em, hd, grt, cid, exp: nowSec() + REFRESH_TTL, aud } satisfies RefreshPayload);
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
  return c.json({ access_token, token_type: 'Bearer', expires_in: ACCESS_TTL, refresh_token, scope: 'cfs' });
}

async function formBody(c: Context): Promise<Record<string, string>> {
  const ct = c.req.header('content-type') || '';
  if (ct.includes('application/json')) {
    const j = await c.req.json().catch(() => null);
    if (!j || typeof j !== 'object' || Array.isArray(j)) return {};
    return Object.fromEntries(Object.entries(j).map(([k, v]) => [k, String(v)]));
  }
  const text = await c.req.text();
  return Object.fromEntries(new URLSearchParams(text));
}

export async function token(c: Context) {
  const b = await formBody(c);
  if (b.grant_type === 'authorization_code') {
    const code = unseal<CodePayload>('code', b.code);
    if (!code || code.exp < nowSec() || code.aud !== resourceUrl(c)) return oauthError(c, 'invalid_grant', 'Code is invalid or expired');
    if (b.client_id && b.client_id !== code.cid) return oauthError(c, 'invalid_grant', 'Code was issued to another client');
    if (b.redirect_uri && b.redirect_uri !== code.ru) return oauthError(c, 'invalid_grant', 'redirect_uri mismatch');
    if (!b.code_verifier || !safeEqual(pkceS256(b.code_verifier), code.cc)) return oauthError(c, 'invalid_grant', 'PKCE verification failed');
    return issueTokens(c, code, code.grt, code.cid);
  }
  if (b.grant_type === 'refresh_token') {
    const rt = unseal<RefreshPayload>('rt', b.refresh_token);
    if (!rt || rt.exp < nowSec() || rt.aud !== resourceUrl(c)) return oauthError(c, 'invalid_grant', 'Refresh token is invalid or expired');
    if (b.client_id && b.client_id !== rt.cid) return oauthError(c, 'invalid_grant', 'Refresh token was issued to another client');
    if (!(await emailAllowed(rt.em, rt.hd))) return oauthError(c, 'invalid_grant', 'Account is no longer allowed');
    const res = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: rt.grt,
        client_id: env('GOOGLE_CLIENT_ID')!,
        client_secret: env('GOOGLE_CLIENT_SECRET')!,
      }),
    });
    const tok: any = await res.json().catch(() => ({}));
    if (!res.ok || !tok.access_token) {
      if (tok.error === 'invalid_grant') return oauthError(c, 'invalid_grant', 'Google sign-in expired or was revoked; connect again');
      c.header('Retry-After', '5');
      return c.json({ error: 'temporarily_unavailable', error_description: `Google refresh failed: ${tok.error || res.status}` }, 503);
    }
    return issueTokens(c, rt, tok.refresh_token || rt.grt, rt.cid);
  }
  return oauthError(c, 'unsupported_grant_type', 'Use authorization_code or refresh_token');
}

export async function readBearer(c: Context): Promise<AccessPayload | null> {
  const h = c.req.header('authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) return null;
  const at = unseal<AccessPayload>('at', m[1].trim());
  if (!at || at.exp < nowSec() || at.aud !== resourceUrl(c)) return null;
  if (!(await emailAllowed(at.em, at.hd))) return null;
  return at;
}
