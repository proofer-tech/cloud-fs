import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.TOKEN_SECRET = 'test-secret-test-secret-test-secret';
process.env.GOOGLE_CLIENT_ID = 'cid.example';
process.env.GOOGLE_CLIENT_SECRET = 'gsecret';
process.env.PUBLIC_BASE_URL = 'https://cfs.example';

const { MemoryBlobStore } = await import('../src/store/memory.js');
const { createServices } = await import('../src/server/services.js');
const { mountRoutes } = await import('../src/server/mount-routes.js');
const { GoogleProvider } = await import('../src/mounts/google.js');
const { LoginRequired, parseDrive, pickDrive } = await import('../src/mounts/context.js');
const { UserMountTable } = await import('../src/mounts/resolver.js');
const { MountService } = await import('../src/mounts/service.js');
const { MountStore } = await import('../src/store/mounts.js');
const { TeamStore } = await import('../src/store/teams.js');
const { MemoryAdapter } = await import('../src/adapters/memory/index.js');
const { seal, unseal } = await import('../src/server/crypto.js');
const { isVfsError } = await import('../src/vfs/errors.js');

const admin = { sub: '1', email: 'admin@proofer.tech' };
const member = { sub: '2', email: 'member@example.com' };

const code = (errno: string) => (error: unknown) => {
  assert.ok(isVfsError(error), String(error));
  assert.equal(error.code, errno);
  return true;
};

/** 구글 대신 쓰는 가짜. 인가 코드와 갱신 토큰에 계정 이메일이 그대로 들어 있다. */
function setup() {
  const blobs = new MemoryBlobStore();
  const access = new Set([admin.email]);
  const revoked = new Set<string>();
  const provider = {
    service: 'gdrive' as const,
    defaultDrive: 'G',
    authorizeUrl: ({ state, redirectUri }: { state: string; redirectUri: string }) =>
      `https://consent.example/?${new URLSearchParams({ state, redirect_uri: redirectUri })}`,
    exchange: async (value: string) => ({ email: value, refreshToken: `rt:${value}` }),
    refresh: async (token: string) =>
      revoked.has(token) ? undefined : { accessToken: `at:${token.slice(3)}`, expiresIn: 3600 },
    resolveRoot: async (_token: string, request: { folder?: string }) => ({
      folderId: `id${request.folder ?? '/'}`,
      name: `My Drive${request.folder ?? ''}`,
    }),
    canAccess: async (token: string) => access.has(token.slice(3)),
  };
  const mounts = new MountStore(blobs);
  const teams = new TeamStore(blobs);
  const deps = { mounts, teams, providers: { gdrive: provider }, baseUrl: () => 'https://cfs.example' };
  const service = new MountService(deps);
  const adapter = new MemoryAdapter();
  const used: string[] = [];
  const adapters = {
    gdrive: (context: { accessToken: () => Promise<string> }) => {
      void context.accessToken().then((t) => used.push(t));
      return adapter;
    },
  };
  const table = (user: typeof admin, workspace?: string) => new UserMountTable(deps, adapters, user, workspace);
  const teamAdmin = createServices(blobs).teamAdmin;
  const app = mountRoutes(service);

  const stateOf = (url: string) => new URL(url).searchParams.get('state')!;
  /** 링크를 받은 사람이 `account` 로 동의한다. */
  const consent = (url: string, account: string) =>
    app.request(`/gdrive/callback?${new URLSearchParams({ code: account, state: stateOf(url) })}`);
  const mount = async (user: typeof admin, request: Record<string, unknown> = {}, account = user.email) => {
    const { loginUrl } = await service.request(user, { service: 'gdrive', ...request });
    const res = await consent(loginUrl, account);
    assert.equal(res.status, 200, await res.clone().text());
    return res;
  };
  return { blobs, access, revoked, mounts, teams, teamAdmin, service, table, app, consent, mount, stateOf, used, adapter };
}

const loginRequired = async (promise: Promise<unknown>) => {
  let url = '';
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof LoginRequired, String(error));
    assert.ok(error.message.includes(error.loginUrl));
    url = error.loginUrl;
    return true;
  });
  return url;
};

// ---------- 문자 배정 ----------

test('drive letters start at the service default, skip used ones and wrap', () => {
  assert.equal(pickDrive([], undefined, 'G'), 'G');
  assert.equal(pickDrive(['G', 'H'], undefined, 'G'), 'I');
  assert.equal(pickDrive(['O'], undefined, 'O'), 'P');
  const fromG = [...'GHIJKLMNOPQRSTUVWXYZ'];
  assert.equal(pickDrive(fromG, undefined, 'G'), 'A');
  assert.throws(() => pickDrive([...fromG, ...'ABCDEF'], undefined, 'G'), code('EQUOTA'));
  assert.throws(() => pickDrive(['team'], 'Team', 'G'), code('EEXIST'));
  assert.equal(parseDrive('g:'), 'G');
  assert.equal(parseDrive('team:'), 'team');
  for (const bad of ['', 'ab/c', 'dev', 'mnt:', '__proto__', 'G::']) assert.throws(() => parseDrive(bad), code('EINVAL'), bad);
});

test('mounting through the callback creates rows with defaults and per-workspace letters', async () => {
  const s = setup();
  await s.mount(admin);
  await s.mount(admin, { mode: 'ro', hidePrivate: false, isDefault: true, root: { folder: '/a' } });
  await s.mount(admin, { drive: 'constructor:' });
  const mine = await s.mounts.readUser(admin.sub);
  assert.deepEqual(Object.keys(mine.mounts).sort(), ['G', 'H', 'constructor']);
  assert.deepEqual(mine.mounts.G, {
    service: 'gdrive', root: { folderId: 'id/', name: 'My Drive' }, mode: 'rw', hidePrivate: true, account: `gdrive:${admin.email}`,
  });
  assert.equal(mine.mounts.H!.mode, 'ro');
  assert.equal(mine.mounts.H!.hidePrivate, false);
  assert.equal(mine.defaultDrive, 'H');
  assert.ok(![...s.blobs.blobs.values()].some((b) => b.text.includes(`rt:${admin.email}`)), 'refresh token is sealed');

  await s.teamAdmin.create(admin, 'proofer');
  await s.mount(admin, { workspace: 'proofer' });
  assert.deepEqual(Object.keys((await s.mounts.readTeam('proofer')).mounts), ['G']);
  await assert.rejects(s.service.request(admin, { service: 'gdrive', drive: 'g' }), code('EEXIST'));
  await assert.rejects(s.service.request(admin, { service: 'onedrive' }), code('ENOTSUP'));
});

test('two consents finishing for the same letter leave one row', async () => {
  const s = setup();
  const a = await s.service.request(admin, { service: 'gdrive', drive: 'X' });
  const b = await s.service.request(admin, { service: 'gdrive', drive: 'X' });
  assert.equal((await s.consent(a.loginUrl, admin.email)).status, 200);
  assert.equal((await s.consent(b.loginUrl, admin.email)).status, 400);
});

// ---------- state ----------

test('forged, expired or foreign state creates nothing', async () => {
  const s = setup();
  const { loginUrl } = await s.service.request(admin, { service: 'gdrive' });
  const state = s.stateOf(loginUrl);
  const opened = unseal<Record<string, unknown>>('mstate', state)!;
  const flipped = state.slice(0, 30) + (state[30] === 'A' ? 'B' : 'A') + state.slice(31);
  const bad = [
    flipped,
    Buffer.from(JSON.stringify({ ...opened, sub: '666' })).toString('base64url'),
    seal('gstate', opened),
    seal('mstate', { ...opened, exp: 1 }),
    seal('mstate', { ...opened, service: 'onedrive' }),
    '',
  ];
  for (const value of bad) {
    const res = await s.app.request(`/gdrive/callback?${new URLSearchParams({ code: admin.email, state: value })}`);
    assert.equal(res.status, 400, value);
  }
  const confirm = await s.app.request('/confirm', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ pending: state }).toString(),
  });
  assert.equal(confirm.status, 400);
  assert.equal(s.blobs.blobs.size, 0);
});

test('a consent by another account waits for confirmation and names the cloud-fs user', async () => {
  const s = setup();
  const { loginUrl } = await s.service.request(admin, { service: 'gdrive' });
  const res = await s.consent(loginUrl, 'someone@else.com');
  const html = await res.text();
  assert.match(html, /admin@proofer\.tech/);
  assert.match(html, /someone@else\.com/);
  assert.deepEqual(await s.mounts.readUser(admin.sub), { mounts: {}, accounts: {}, teamAccounts: {} });

  const pending = /name="pending" value="([^"]+)"/.exec(html)![1]!;
  const done = await s.app.request('/confirm', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ pending }).toString(),
  });
  assert.equal(done.status, 200);
  assert.equal((await s.mounts.readUser(admin.sub)).mounts.G!.account, 'gdrive:someone@else.com');
});

// ---------- 콜백 실패와 겹친 콜백 ----------

const callback = (s: ReturnType<typeof setup>, query: Record<string, string>) =>
  s.app.request(`/gdrive/callback?${new URLSearchParams(query)}`);

test('a failed sign-in shows the escaped, clipped description and logs it without code or state', async (t) => {
  const s = setup();
  const log = t.mock.method(console, 'error', () => {});
  const { loginUrl } = await s.service.request(admin, { service: 'gdrive' });
  const state = s.stateOf(loginUrl);
  const res = await callback(s, {
    state,
    code: 'secret-code',
    error: 'server_error',
    error_description: `AADSTS1: <script>x</script>\nsecret-code ${state} ${'가'.repeat(2000)}TAIL`,
  });
  const html = await res.text();
  assert.equal(res.status, 400);
  assert.match(html, /server_error - AADSTS1: &lt;script&gt;x&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script|TAIL/);
  assert.match(html, /Run the mount command again/);

  assert.equal(log.mock.callCount(), 1);
  const line = String((log.mock.calls[0]!.arguments as unknown[])[0]);
  assert.match(line, /"service":"gdrive","error":"server_error","description":"AADSTS1: /);
  assert.ok(!line.includes(state) && !line.includes('secret-code') && !line.includes('\n') && !line.includes('TAIL'));
  assert.ok(line.length < 800);

  // 오류로 끝난 링크는 아직 쓰지 않은 것이라 다시 동의할 수 있다.
  assert.equal((await callback(s, { state, code: admin.email })).status, 200);
});

test('an expired link does not show the description but still logs it', async (t) => {
  const s = setup();
  const log = t.mock.method(console, 'error', () => {});
  const res = await callback(s, { state: 'x', error: 'access_denied', error_description: 'call this number' });
  assert.equal(res.status, 400);
  assert.doesNotMatch(await res.text(), /call this number/);
  assert.match(String((log.mock.calls[0]!.arguments as unknown[])[0]), /call this number.*"validState":false/);
});

test('a second callback for the same link explains itself and mounts nothing more', async (t) => {
  const s = setup();
  t.mock.method(console, 'error', () => {});
  const { loginUrl } = await s.service.request(admin, { service: 'gdrive' });
  const state = s.stateOf(loginUrl);

  // 첫 콜백이 코드를 교환하는 동안 둘째가 온다.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let started!: () => void;
  const exchanging = new Promise<void>((resolve) => (started = resolve));
  const exchange = s.service.exchange.bind(s.service);
  t.mock.method(s.service, 'exchange', async (...args: Parameters<typeof exchange>) => {
    started();
    await gate;
    return exchange(...args);
  });
  const first = callback(s, { state, code: admin.email });
  await exchanging;
  const repeats: Record<string, string>[] = [{ state, error: 'server_error' }, { state, code: admin.email }];
  for (const query of repeats) {
    const second = await callback(s, query);
    assert.equal(second.status, 409);
    const html = await second.text();
    assert.match(html, /already used/);
    assert.match(html, /<code>mount<\/code>.*run the mount command again/s);
  }
  release();
  assert.equal((await first).status, 200);
  assert.equal((await callback(s, { state, error: 'server_error' })).status, 409);
  assert.deepEqual(Object.keys((await s.mounts.readUser(admin.sub)).mounts), ['G']);
  assert.ok(![...s.blobs.blobs.values()].some((b) => b.text.includes(state)), 'the state itself is not stored');
});

test('two consents arriving together for one link mount once, and expired links are forgotten', async () => {
  const s = setup();
  const { loginUrl } = await s.service.request(admin, { service: 'gdrive' });
  const both = await Promise.all([s.consent(loginUrl, admin.email), s.consent(loginUrl, admin.email)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.deepEqual(Object.keys((await s.mounts.readUser(admin.sub)).mounts), ['G']);

  assert.equal(await s.mounts.claimLink('9', 'old', 10, 5), true);
  assert.equal(await s.mounts.claimLink('9', 'new', 20, 11), true);
  assert.equal(await s.mounts.linkClaimed('9', 'old'), false);
  assert.equal(await s.mounts.linkClaimed('9', 'new'), true);
});

const confirmation = async (s: ReturnType<typeof setup>, url: string, account: string) => {
  const html = await (await s.consent(url, account)).text();
  const pending = /name="pending" value="([^"]+)"/.exec(html)![1]!;
  return () =>
    s.app.request('/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ pending }).toString(),
    });
};

test('confirming twice, together or in turn, mounts once', async () => {
  const s = setup();
  const { loginUrl } = await s.service.request(admin, { service: 'gdrive' });
  const confirm = await confirmation(s, loginUrl, 'someone@else.com');
  const both = await Promise.all([confirm(), confirm()]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  const later = await confirm();
  assert.equal(later.status, 409);
  assert.match(await later.text(), /already used/);
  assert.deepEqual(Object.keys((await s.mounts.readUser(admin.sub)).mounts), ['G']);
});

test('a confirmation that failed to mount can be tried again', async () => {
  const s = setup();
  const { loginUrl } = await s.service.request(admin, { service: 'gdrive' });
  const confirm = await confirmation(s, loginUrl, 'someone@else.com');
  s.revoked.add('rt:someone@else.com');
  assert.equal((await confirm()).status, 403);
  s.revoked.clear();
  assert.equal((await confirm()).status, 200);
  assert.deepEqual(Object.keys((await s.mounts.readUser(admin.sub)).mounts), ['G']);
});

// ---------- 팀 관리 ----------

test('only admins change the roster and team mounts', async () => {
  const s = setup();
  await s.teamAdmin.create(admin, 'proofer');
  await assert.rejects(s.teamAdmin.create(member, 'Proofer'), code('EEXIST'));
  await s.teamAdmin.add(admin, 'proofer', 'Member@Example.com');
  await assert.rejects(s.teamAdmin.add(admin, 'proofer', member.email), code('EEXIST'));
  await s.mount(admin, { workspace: 'proofer' });

  for (const attempt of [
    () => s.teamAdmin.add(member, 'proofer', 'x@y.com'),
    () => s.teamAdmin.remove(member, 'proofer', admin.email),
    () => s.teamAdmin.promote(member, 'proofer', member.email),
    () => s.teamAdmin.add(member, 'ghost', 'x@y.com'),
    () => s.service.request(member, { service: 'gdrive', workspace: 'proofer' }),
    () => s.service.unmount(member, 'G', 'proofer'),
    () => s.service.configure(member, 'G', { mode: 'ro' }, 'proofer'),
    () => s.teamAdmin.members({ sub: '3', email: 'out@x.com' }, 'proofer'),
  ]) {
    await assert.rejects(attempt(), code('EACCES'));
  }
  assert.deepEqual(await s.teamAdmin.list(member), [{ name: 'proofer', role: 'member' }]);
  await assert.rejects(s.teamAdmin.remove(admin, 'proofer', admin.email), code('EPERM'));

  await s.teamAdmin.promote(admin, 'proofer', member.email);
  await s.service.configure(member, 'G', { mode: 'ro', hidePrivate: false, isDefault: true }, 'proofer');
  const team = await s.mounts.readTeam('proofer');
  assert.equal(team.mounts.G!.mode, 'ro');
  assert.equal(team.defaultDrive, 'G');
  await s.service.unmount(member, 'G:', 'proofer');
  assert.deepEqual((await s.mounts.readTeam('proofer')).mounts, {});
  await s.teamAdmin.remove(member, 'proofer', admin.email);
  await assert.rejects(s.table(admin, 'proofer').list(), code('EACCES'));
});

test('an admin demoted before the consent finishes cannot add the team mount', async () => {
  const s = setup();
  await s.teamAdmin.create(admin, 'proofer');
  await s.teamAdmin.add(admin, 'proofer', member.email);
  await s.teamAdmin.promote(admin, 'proofer', member.email);
  const { loginUrl } = await s.service.request(admin, { service: 'gdrive', workspace: 'proofer' });
  await s.teamAdmin.remove(member, 'proofer', admin.email);
  assert.equal((await s.consent(loginUrl, admin.email)).status, 403);
  assert.deepEqual((await s.mounts.readTeam('proofer')).mounts, {});
});

// ---------- 팀원의 접속 ----------

test('a member gets a login link, then EACCES or the mount depending on the root', async () => {
  const s = setup();
  await s.teamAdmin.create(admin, 'proofer');
  await s.teamAdmin.add(admin, 'proofer', member.email);
  await s.mount(admin, { workspace: 'proofer' });
  assert.ok(await s.table(admin, 'proofer').get('G'));

  const url = await loginRequired(s.table(member).get('G', 'proofer'));
  const denied = await s.consent(url, member.email);
  assert.equal(denied.status, 403);
  await loginRequired(s.table(member, 'proofer').get('G'));

  s.access.add(member.email);
  assert.equal((await s.consent(url, member.email)).status, 200);
  assert.ok(await s.table(member, 'proofer').get('G'));

  s.access.delete(member.email);
  await assert.rejects(s.table(member, 'proofer').get('G'), code('EACCES'));
  s.revoked.add(`rt:${member.email}`);
  await loginRequired(s.table(member, 'proofer').get('G'));
  assert.equal(await s.table(member, 'proofer').get('Z'), undefined);
});

test('an account already connected is used for a team mount without asking again', async () => {
  const s = setup();
  s.access.add(member.email);
  await s.teamAdmin.create(admin, 'proofer');
  await s.teamAdmin.add(admin, 'proofer', member.email);
  await s.mount(admin, { workspace: 'proofer' });
  await s.mount(member);
  assert.ok(await s.table(member, 'proofer').get('G'));
  assert.equal((await s.mounts.readUser(member.sub)).teamAccounts['proofer/G'], `gdrive:${member.email}`);
});

test('a ro mount refuses writes before they reach the adapter', async () => {
  const s = setup();
  await s.mount(admin, { mode: 'ro', isDefault: true });
  const table = s.table(admin);
  const ops = (await table.get('g'))!;
  await assert.rejects(ops.write('/a', new Uint8Array()), code('EROFS'));
  await assert.rejects(ops.mkdir('/d'), code('EROFS'));
  await assert.rejects(ops.unlink('/a'), code('EROFS'));
  assert.equal((await ops.stat('/')).readOnly, true);
  s.adapter.seed('/found.md', { data: 'needle' });
  assert.deepEqual((await ops.search!('/', 'needle')).map((h) => h.stat.readOnly), [true]);
  assert.deepEqual((await ops.readdir('/')).map((e) => e.readOnly), [true]);
  assert.equal((await table.home())!.drive, 'G');
});

test('the app serves the mount callback', async () => {
  const { default: app } = await import('../src/index.js');
  const res = await app.request('https://cfs.example/mount/gdrive/callback?state=x', { headers: { host: 'cfs.example' } });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /invalid or expired/);
});

// ---------- 구글 제공자 ----------

test('the Google provider resolves roots to ids and reports no access', async () => {
  const seen: URL[] = [];
  const google = new GoogleProvider((async (input: any) => {
    const url = new URL(String(input));
    seen.push(url);
    if (url.pathname.endsWith('/drives')) return Response.json({ drives: [{ id: 'D1', name: '팀 프루퍼' }] });
    if (url.pathname.endsWith('/files/root')) return Response.json({ id: 'MYROOT' });
    if (url.pathname.endsWith('/files/gone')) return Response.json({ error: {} }, { status: 404 });
    if (url.pathname.endsWith('/files/busy')) {
      return Response.json({ error: { errors: [{ reason: 'userRateLimitExceeded' }] } }, { status: 403 });
    }
    return Response.json({ files: [{ id: 'F1', name: '프로젝트' }] });
  }) as typeof fetch);

  assert.deepEqual(await google.resolveRoot('t', {}), { driveId: undefined, folderId: 'MYROOT', name: 'My Drive' });
  assert.deepEqual(await google.resolveRoot('t', { drive: '팀 프루퍼', folder: '/프로젝트' }), {
    driveId: 'D1', folderId: 'F1', name: '팀 프루퍼/프로젝트',
  });
  assert.equal(seen.at(-1)!.searchParams.get('driveId'), 'D1');
  assert.equal(seen.at(-1)!.searchParams.get('supportsAllDrives'), 'true');
  await assert.rejects(google.resolveRoot('t', { folder: '없음' }), code('ENOENT'));
  assert.equal(await google.canAccess('t', { folderId: 'gone', name: 'x' }), false);
  await assert.rejects(google.canAccess('t', { folderId: 'busy', name: 'x' }), code('EIO'));
});

test('the Google consent asks for Drive and refuses a grant without it', async () => {
  let scope = 'openid email';
  const id_token = `x.${Buffer.from(JSON.stringify({ email: 'a@b.com', email_verified: true })).toString('base64url')}.y`;
  const google = new GoogleProvider((async () =>
    Response.json({ access_token: 'at', refresh_token: 'rt', id_token, scope })) as typeof fetch);
  const url = new URL(google.authorizeUrl({ state: 's', redirectUri: 'https://cfs.example/mount/gdrive/callback' }));
  assert.match(url.searchParams.get('scope')!, /auth\/drive$/);
  assert.equal(url.searchParams.get('access_type'), 'offline');
  await assert.rejects(google.exchange('c', 'r'), code('EACCES'));
  scope += ' https://www.googleapis.com/auth/drive';
  assert.deepEqual(await google.exchange('c', 'r'), { email: 'a@b.com', refreshToken: 'rt' });
});
