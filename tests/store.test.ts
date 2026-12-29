import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BlobError, BlobPreconditionFailedError } from '@vercel/blob';

process.env.TOKEN_SECRET = 'test-secret-test-secret-test-secret';

const { PreconditionFailed, sleep, updateJson } = await import('../src/store/blob.js');
const { MemoryBlobStore } = await import('../src/store/memory.js');
const { VercelBlobStore } = await import('../src/store/vercel.js');
const { MountStore } = await import('../src/store/mounts.js');
const { TeamStore, teamKey } = await import('../src/store/teams.js');
const { SessionBusy, SessionStore } = await import('../src/store/sessions.js');
const { resolvePath } = await import('../src/vfs/path.js');

const root = { name: '내 드라이브' };
const mount = { service: 'gdrive' as const, root, mode: 'rw' as const, hidePrivate: true };

// ---------- blob ----------

test('updateJson rereads after a lost ifMatch and keeps both changes', async () => {
  const blobs = new MemoryBlobStore();
  const add = (key: string) =>
    updateJson<Record<string, number>, void>(blobs, 'x.json', (current) => ({ value: { ...current, [key]: 1 }, result: undefined }));
  await Promise.all([add('a'), add('b'), add('c')]);
  assert.deepEqual(JSON.parse((await blobs.get('x.json'))!.text), { a: 1, b: 1, c: 1 });
});

test('the Vercel store reads uncached and writes with ifMatch', async () => {
  const calls: any[] = [];
  let failure: Error | undefined;
  let exists = false;
  const store = new VercelBlobStore({
    get: (async (path: string, options: unknown) => {
      calls.push(['get', path, options]);
      return exists ? { statusCode: 200, stream: new Response('{}').body, blob: { etag: 'W/"e1"' } } : null;
    }) as any,
    put: (async (path: string, _body: unknown, options: unknown) => {
      calls.push(['put', path, options]);
      if (failure) throw failure;
      return {};
    }) as any,
  });

  assert.equal(await store.get('p'), null);
  assert.deepEqual(calls.at(-1)[2], { access: 'private', useCache: false });

  await store.put('p', '{}', null);
  assert.equal(calls.at(-1)[2].access, 'private');
  assert.equal(calls.at(-1)[2].allowOverwrite, false);
  await store.put('p', '{}', '"e1"');
  assert.equal(calls.at(-1)[2].ifMatch, '"e1"');

  exists = true;
  assert.deepEqual(await store.get('p'), { text: '{}', etag: '"e1"' });
  failure = new BlobPreconditionFailedError();
  await assert.rejects(store.put('p', '{}', '"e0"'), PreconditionFailed);
  failure = new Error('This blob already exists');
  await assert.rejects(store.put('p', '{}', null), PreconditionFailed);
  exists = false;
  await assert.rejects(store.put('p', '{}', null), /already exists/);
  // The real store answers ifMatch on a missing blob with a plain BlobError.
  failure = new BlobError('The specified key does not exist.');
  await assert.rejects(store.put('p', '{}', '"e1"'), PreconditionFailed);
  exists = true;
  failure = new BlobError('Unknown error');
  await assert.rejects(store.put('p', '{}', '"e1"'), /Unknown error/);
});

// ---------- mounts ----------

test('personal and team mount tables, with tokens only sealed and only in the personal one', async () => {
  const blobs = new MemoryBlobStore();
  const mounts = new MountStore(blobs);
  const key = await mounts.saveAccount('1', 'gdrive', 'A@x.com', 'plain-refresh-token');
  await mounts.updateUser('1', (table) => {
    table.mounts.G = { ...mount, account: key };
    table.teamAccounts['dev/G'] = key;
  });

  // A caller handing over a personal row must not leak its account into the team table.
  await mounts.updateTeam('Dev', (table) => {
    table.mounts.g = { ...mount, account: key, refreshToken: 'plain-refresh-token' } as any;
  });

  assert.deepEqual([...blobs.blobs.keys()].sort(), ['teams/dev/mounts.json', 'users/1/mounts.json']);
  assert.deepEqual(await mounts.readTeam('dev'), { mounts: { G: { ...mount } } });
  const teamText = blobs.blobs.get('teams/dev/mounts.json')!.text;
  assert.doesNotMatch(teamText, /token|account|x\.com/i);
  assert.doesNotMatch(blobs.blobs.get('users/1/mounts.json')!.text, /plain-refresh-token/);

  assert.equal((await mounts.readUser('1')).mounts.G!.account, key);
  assert.equal(await mounts.refreshToken('1', key), 'plain-refresh-token');
  assert.equal(await mounts.refreshToken('2', key), undefined);
  await mounts.saveAccount('1', 'gdrive', 'a@x.com', 'rotated');
  assert.equal(await mounts.refreshToken('1', key), 'rotated');

  // A sealed value copied into another user's table does not open.
  const stolen = (await mounts.readUser('1')).accounts[key]!;
  await mounts.updateUser('2', (table) => void (table.accounts[key] = stolen));
  await assert.rejects(mounts.refreshToken('2', key), /cannot open/);
});

// ---------- teams ----------

test('rosters keep admin roles and never lose the last admin', async () => {
  const teams = new TeamStore(new MemoryBlobStore());
  assert.equal(await teams.create('Dev', 'Boss@x.com'), true);
  assert.equal(await teams.create('dev', 'other@x.com'), false);
  await teams.update('dev', (team) => void (team.members['Guest@Partner.com'] = 'member'));
  assert.deepEqual((await teams.get('DEV'))!.members, { 'boss@x.com': 'admin', 'guest@partner.com': 'member' });
  assert.equal(await teams.isMember('GUEST@partner.com'), true);
  assert.equal(await teams.isMember('nobody@x.com'), false);
  await assert.rejects(teams.update('dev', (team) => void delete team.members['boss@x.com']), /admin/);
  assert.equal(await teams.isMember('boss@x.com'), true);
  await assert.rejects(teams.update('ghost', () => {}), /no such team/);
  for (const bad of ['a', 'me', 'ME', 'x/y', '..']) assert.throws(() => teamKey(bad), bad);
});

test('the app lets a roster member outside the allow lists sign in', async () => {
  process.env.PUBLIC_BASE_URL = 'https://cfs.example';
  process.env.ALLOWED_DOMAINS = 'proofer.tech';
  const { TeamStore: Teams } = await import('../src/store/teams.js');
  const { VercelBlobStore: Vercel } = await import('../src/store/vercel.js');
  const blobs = new MemoryBlobStore();
  await new Teams(blobs).create('dev', 'guest@partner.com');
  // src/server/index.ts builds its own store, so swap the Blob behind it.
  Vercel.prototype.get = (path) => blobs.get(path);
  const { default: app } = await import('../src/index.js');
  const { seal } = await import('../src/server/crypto.js');

  const status = async (email: string) => {
    const at = seal('at', { sub: '9', em: email, exp: 4_000_000_000, aud: 'https://cfs.example/mcp' });
    const res = await app.request('https://cfs.example/mcp', { method: 'GET', headers: { host: 'cfs.example', authorization: `Bearer ${at}` } });
    return res.status;
  };
  assert.equal(await status('guest@partner.com'), 405); // past auth
  assert.equal(await status('stranger@partner.com'), 401);
});

// ---------- sessions ----------

// Generous against timer jitter on a loaded machine.
const fast = { leaseMs: 600, waitMs: 10_000, pollMs: 5 };

test('session state is saved per session and per user', async () => {
  const sessions = new SessionStore(new MemoryBlobStore(), fast);
  assert.deepEqual(await sessions.read('1', 's'), { dirStack: [] });
  const cwd = resolvePath('G:/a/b');
  const state = { workspace: 'dev', cwd, dirStack: [resolvePath('O:/')] };
  assert.deepEqual(await sessions.exclusive('1', 's', async () => ({ result: 'ok', state })), { result: 'ok', committed: true });
  assert.deepEqual(await sessions.read('1', 's'), state);
  assert.deepEqual(await sessions.read('1', 't'), { dirStack: [] });
  assert.deepEqual(await sessions.read('2', 's'), { dirStack: [] });
});

test('calls in one session run one at a time, in arrival order, each seeing the last state', async () => {
  const blobs = new MemoryBlobStore();
  let running = 0;
  const order: number[] = [];
  // Separate stores, as separate serverless instances would be.
  const calls = [];
  for (let i = 0; i < 4; i++) {
    calls.push(
      new SessionStore(blobs, fast).exclusive('1', 's', async (state) => {
        assert.equal(++running, 1);
        await sleep(i === 0 ? 900 : 5); // longer than the lease: the heartbeat keeps the turn
        running--;
        order.push(i);
        return { result: state.dirStack.length, state: { dirStack: [...state.dirStack, resolvePath('G:/')] } };
      }),
    );
    await sleep(2);
  }
  const results = await Promise.all(calls);
  assert.deepEqual(order, [0, 1, 2, 3]);
  assert.deepEqual(results.map((r) => [r.result, r.committed]), [[0, true], [1, true], [2, true], [3, true]]);
});

test('a failed call passes the turn on without saving state', async () => {
  const sessions = new SessionStore(new MemoryBlobStore(), fast);
  await assert.rejects(sessions.exclusive('1', 's', async () => Promise.reject(new Error('boom'))), /boom/);
  assert.equal((await sessions.exclusive('1', 's', async () => ({ result: 1 }))).committed, true);
});

test('an unfinished lease expires and the next call goes on; the stale call cannot overwrite', async () => {
  const blobs = new MemoryBlobStore();
  // An instance that froze: nothing it sends reaches the store until it thaws.
  let thaw!: () => void;
  let frozen: Promise<void> | undefined;
  const deadBlobs = {
    get: async (path: string) => (await frozen, blobs.get(path)),
    put: (path: string, text: string, ifMatch: string | null) => blobs.put(path, text, ifMatch),
  };
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  let finish!: () => void;
  const stale = new SessionStore(deadBlobs, fast).exclusive('1', 's', () => {
    frozen = new Promise((resolve) => (thaw = resolve));
    started();
    return new Promise<{ result: string; state: { workspace: string; dirStack: [] } }>(
      (resolve) => (finish = () => resolve({ result: 'late', state: { workspace: 'stale', dirStack: [] } })),
    );
  });
  await running;

  const next = await new SessionStore(blobs, fast).exclusive('1', 's', async () => ({
    result: 'next',
    state: { workspace: 'new', dirStack: [] },
  }));
  assert.equal(next.committed, true);

  thaw();
  finish();
  assert.deepEqual(await stale, { result: 'late', committed: false });
  assert.equal((await new SessionStore(blobs).read('1', 's')).workspace, 'new');
});

test('waiting gives up after waitMs, and the abandoned turn is skipped', async () => {
  const blobs = new MemoryBlobStore();
  let finish!: () => void;
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  const holder = new SessionStore(blobs, fast).exclusive('1', 's', () => {
    started();
    return new Promise<{ result: number }>((resolve) => (finish = () => resolve({ result: 1 })));
  });
  await running;
  const impatient = new SessionStore(blobs, { ...fast, waitMs: 20 });
  await assert.rejects(impatient.exclusive('1', 's', async () => ({ result: 2 })), SessionBusy);
  finish();
  assert.equal((await holder).committed, true);
  assert.equal((await new SessionStore(blobs, fast).exclusive('1', 's', async () => ({ result: 3 }))).result, 3);
});
