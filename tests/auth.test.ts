import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { Hono } from 'hono';

process.env.TOKEN_SECRET = 'test-secret-test-secret-test-secret';
process.env.GOOGLE_CLIENT_ID = 'cid.example';
process.env.GOOGLE_CLIENT_SECRET = 'gsecret';
process.env.PUBLIC_BASE_URL = 'https://cfs.example';
process.env.ALLOWED_EMAILS = 'solo@gmail.com';
process.env.ALLOWED_DOMAINS = 'proofer.tech';

const { default: app } = await import('../src/index.js');
const { GOOGLE_SCOPES, setTeamRosterLookup } = await import('../src/server/oauth.js');
const { handleMcp } = await import('../src/mcp/handler.js');
const { buildServer } = await import('../src/mcp/server.js');
const { pkceS256, seal } = await import('../src/server/crypto.js');

const BASE = 'https://cfs.example';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const VERIFIER = 'v'.repeat(50);
const host = { host: 'cfs.example' };

// Fake Google token endpoint: `who` is the account that signs in.
let who: { sub: string; email: string; hd?: string; email_verified: boolean };
let googleCalls: string[] = [];
let googleDown = false;
globalThis.fetch = (async (input: any, init: any) => {
  const url = String(input);
  googleCalls.push(url);
  assert.equal(url, 'https://oauth2.googleapis.com/token');
  if (googleDown) return Response.json({ error: 'invalid_grant' }, { status: 400 });
  const refresh = new URLSearchParams(init.body).get('grant_type') === 'refresh_token';
  const id_token = `x.${Buffer.from(JSON.stringify(who)).toString('base64url')}.y`;
  return Response.json({ access_token: 'gat', expires_in: 3600, id_token, ...(refresh ? {} : { refresh_token: 'grt' }) });
}) as typeof fetch;

beforeEach(() => {
  who = { sub: '1', email: 'a@proofer.tech', hd: 'proofer.tech', email_verified: true };
  googleCalls = [];
  googleDown = false;
  setTeamRosterLookup(async () => false);
});

const req = (path: string, init: RequestInit = {}) => app.request(`${BASE}${path}`, { ...init, headers: { ...host, ...init.headers } });
const form = (body: Record<string, string>) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() });

async function register(uri = REDIRECT) {
  return req('/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [uri] }) });
}

/** Runs register -> authorize -> Google callback and returns what Claude gets back. */
async function signIn() {
  const { client_id } = (await (await register()).json()) as any;
  const q = new URLSearchParams({ client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: pkceS256(VERIFIER), code_challenge_method: 'S256', state: 's1' });
  const toGoogle = new URL((await req(`/authorize?${q}`)).headers.get('location')!);
  const cb = await req(`/oauth/google/callback?${new URLSearchParams({ code: 'g', state: toGoogle.searchParams.get('state')! })}`);
  return { client_id, toGoogle, back: new URL(cb.headers.get('location')!).searchParams };
}

async function tokens() {
  const { client_id, back } = await signIn();
  const res = await req('/token', form({ grant_type: 'authorization_code', code: back.get('code')!, client_id, redirect_uri: REDIRECT, code_verifier: VERIFIER }));
  assert.equal(res.status, 200);
  return { client_id, ...((await res.json()) as { access_token: string; refresh_token: string }) };
}

test('discovery documents point at the fixed base URL, and other hosts are refused', async () => {
  const as = (await (await req('/.well-known/oauth-authorization-server')).json()) as any;
  assert.equal(as.issuer, BASE);
  assert.equal(as.registration_endpoint, `${BASE}/register`);
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  const pr = (await (await req('/.well-known/oauth-protected-resource/mcp')).json()) as any;
  assert.equal(pr.resource, `${BASE}/mcp`);
  assert.equal((await app.request('https://preview.example/', { headers: { host: 'preview.example' } })).status, 421);
});

test('only Claude redirect URIs register', async () => {
  assert.equal((await register('http://localhost:5555/callback')).status, 201);
  assert.equal((await register('https://evil.example/cb')).status, 400);
});

test('sign-in asks Google for identity only', async () => {
  const { toGoogle } = await signIn();
  assert.deepEqual(GOOGLE_SCOPES, ['openid', 'email']);
  assert.equal(toGoogle.searchParams.get('scope'), 'openid email');
  assert.equal(toGoogle.searchParams.get('include_granted_scopes'), null);
});

test('allowed domain and allowed email sign in', async () => {
  assert.ok((await signIn()).back.get('code'));
  who = { sub: '2', email: 'Solo@gmail.com', email_verified: true };
  assert.ok((await signIn()).back.get('code'));
});

test('others are refused without revoking the Google grant', async () => {
  for (const bad of [
    { sub: '3', email: 'x@other.com', hd: 'other.com', email_verified: true },
    { sub: '4', email: 'x@proofer.tech', email_verified: true }, // personal account, no hd
    { sub: '5', email: 'a@proofer.tech', hd: 'proofer.tech', email_verified: false },
  ]) {
    who = bad;
    const { back } = await signIn();
    assert.equal(back.get('error'), 'access_denied', bad.email);
    assert.equal(back.get('code'), null);
  }
  assert.ok(googleCalls.every((u) => !u.includes('revoke')));
});

test('a team roster member signs in from outside the allow lists, until removed', async () => {
  who = { sub: '6', email: 'guest@partner.com', email_verified: true };
  setTeamRosterLookup(async (e) => e === 'guest@partner.com');
  const t = await tokens();
  setTeamRosterLookup(async () => false);
  const refreshed = await req('/token', form({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: t.client_id }));
  assert.equal(refreshed.status, 400);
  assert.equal((await mcp(t.access_token, initialize)).status, 401);
});

test('wrong PKCE verifier is refused', async () => {
  const { client_id, back } = await signIn();
  const res = await req('/token', form({ grant_type: 'authorization_code', code: back.get('code')!, client_id, code_verifier: 'w'.repeat(50) }));
  assert.equal(res.status, 400);
});

test('refresh checks the Google account is still alive', async () => {
  const t = await tokens();
  const body = { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: t.client_id };
  assert.equal((await req('/token', form(body))).status, 200);
  googleDown = true;
  assert.equal((await req('/token', form(body))).status, 400);
});

// ---------- MCP sessions ----------

const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } };
const ping = { jsonrpc: '2.0', id: 2, method: 'ping' };

const mcpInit = (token: string, body: unknown, sessionId?: string) => ({
  method: 'POST',
  headers: {
    ...host,
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
  },
  body: JSON.stringify(body),
});
const mcp = (token: string, body: unknown, sessionId?: string) => req('/mcp', mcpInit(token, body, sessionId));

test('initialize issues Mcp-Session-Id and the next request reads it', async () => {
  const { access_token } = await tokens();
  const seen: string[] = [];
  const spy = new Hono().all('/mcp', (c) => handleMcp(c, (ctx) => (seen.push(ctx.sessionId), buildServer(ctx))));

  const init = await spy.request(`${BASE}/mcp`, mcpInit(access_token, initialize));
  assert.equal(init.status, 200);
  const id = init.headers.get('mcp-session-id')!;
  assert.match(id, /^[\x21-\x7e]+$/);

  const next = await spy.request(`${BASE}/mcp`, mcpInit(access_token, ping, id));
  assert.equal(next.status, 200);
  assert.equal(seen.length, 2);
  assert.equal(seen[0], seen[1]);
});

test('missing, forged, expired and foreign session ids are refused', async () => {
  const a = (await tokens()).access_token;
  const id = (await mcp(a, initialize)).headers.get('mcp-session-id')!;
  assert.equal((await mcp(a, ping, id)).status, 200);
  assert.equal((await mcp(a, ping)).status, 400);
  assert.equal((await mcp(a, ping, 'z'.repeat(80))).status, 404);
  assert.equal((await mcp(a, ping, seal('session', { sid: 's', sub: '1', exp: 0 }))).status, 404);
  who = { sub: '2', email: 'b@proofer.tech', hd: 'proofer.tech', email_verified: true };
  const b = (await tokens()).access_token;
  assert.equal((await mcp(b, ping, id)).status, 404);
});

test('MCP without a token gets a discovery challenge', async () => {
  const res = await req('/mcp', { method: 'POST', body: '{}' });
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate')!, /resource_metadata="https:\/\/cfs\.example/);
});
