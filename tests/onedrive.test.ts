import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';

process.env.TOKEN_SECRET = 'test-secret-test-secret-test-secret';
process.env.MICROSOFT_CLIENT_ID = 'ms-client';
process.env.MICROSOFT_CLIENT_SECRET = 'ms-secret';
process.env.PUBLIC_BASE_URL = 'https://cfs.example';

const { OneDriveAdapter } = await import('../src/adapters/onedrive/index.js');
const { CHUNK, SIMPLE_UPLOAD_LIMIT } = await import('../src/adapters/onedrive/client.js');
const { MicrosoftProvider } = await import('../src/mounts/microsoft.js');
const { createServices } = await import('../src/server/services.js');
const { mountRoutes } = await import('../src/server/mount-routes.js');
const { MemoryBlobStore } = await import('../src/store/memory.js');
const { MountStore } = await import('../src/store/mounts.js');
const { TrashStore } = await import('../src/store/trash.js');
const { staticMounts, ShellFs } = await import('../src/shell/fs.js');
const { isVfsError } = await import('../src/vfs/errors.js');
const { resolvePath } = await import('../src/vfs/path.js');
const { createRegistry } = await import('../src/commands/index.js');
const { exec } = await import('../src/shell/exec.js');
const { hidePrivate } = await import('../src/vfs/private.js');

const GRAPH = 'https://graph.microsoft.com/v1.0';

const code = (errno: string) => (error: unknown) => {
  assert.ok(isVfsError(error), String(error));
  assert.equal(error.code, errno, error.message);
  return true;
};

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array) => new TextDecoder().decode(data);

interface Item {
  fileSystemInfo?: { lastModifiedDateTime: string };
  id: string;
  drive: string;
  parent?: string;
  name: string;
  folder: boolean;
  data: Buffer;
  version: number;
  deleted: boolean;
  remote?: boolean;
}

interface Call {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: any;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const fail = (status: number, errorCode: string) => json({ error: { code: errorCode, message: errorCode } }, status);

/** 어댑터와 제공자가 부르는 만큼만 흉내 내는 Graph 와 로그인 서버. */
class FakeGraph {
  items = new Map<string, Item>();
  drives = new Map<string, { id: string; name: string; webUrl: string; site?: string }>();
  sites = [{ id: 'site1', name: 'team', displayName: '팀 사이트', path: 'contoso.sharepoint.com:/sites/team' }];
  calls: Call[] = [];
  driveType = 'personal';
  /** 복사 진행 조회에서 먼저 돌려줄 응답. */
  monitor: unknown[] = [];
  email = 'me@example.com';
  refreshToken = 'rt-1';
  rotate?: string;
  scope = 'https://graph.microsoft.com/Files.ReadWrite.All openid profile';
  /** 업로드 세션을 만든 뒤에 끼워 넣을 일. */
  duringUpload?: () => void;
  private next = 0;
  private uploads = new Map<string, { data: Buffer[]; done: (data: Buffer) => Response }>();

  constructor() {
    this.drive('d1', 'OneDrive', 'https://my.example/me/Documents');
    this.drive('b!lib', '문서', 'https://contoso.sharepoint.com/sites/team/Shared%20Documents', 'site1');
    this.drive('b!design', '디자인', 'https://contoso.sharepoint.com/sites/team/design', 'site1');
  }

  private drive(id: string, name: string, webUrl: string, site?: string) {
    this.drives.set(id, { id, name, webUrl, site });
    this.items.set(`${id}-root`, { id: `${id}-root`, drive: id, name: 'root', folder: true, data: Buffer.alloc(0), version: 1, deleted: false });
  }

  add(name: string, content: string | null, parent = 'd1-root', extra: Partial<Item> = {}): Item {
    const item: Item = {
      id: `item${++this.next}`,
      drive: this.items.get(parent)!.drive,
      parent,
      name,
      folder: content === null,
      data: Buffer.from(content ?? ''),
      version: 1,
      deleted: false,
      ...extra,
    };
    this.items.set(item.id, item);
    return item;
  }

  live(parent = 'd1-root'): Item[] {
    return [...this.items.values()].filter((i) => i.parent === parent && !i.deleted);
  }

  names(parent = 'd1-root'): string[] {
    return this.live(parent).map((i) => i.name).sort();
  }

  content(name: string, parent = 'd1-root'): string {
    return this.live(parent).find((i) => i.name === name)!.data.toString();
  }

  private pathOf(id: string): string {
    const item = this.items.get(id)!;
    return item.parent ? `${this.pathOf(item.parent)}/${encodeURIComponent(item.name)}` : `/drives/${item.drive}/root:`;
  }

  private meta(i: Item, withPath = true) {
    return {
      id: i.id,
      name: i.name,
      size: i.data.length,
      eTag: `"e-${i.id},${i.version}"`,
      cTag: `"c-${i.id},${i.version}"`,
      createdDateTime: '2026-01-01T00:00:00Z',
      lastModifiedDateTime: '2026-01-02T00:00:00Z',
      ...(i.fileSystemInfo ? { fileSystemInfo: i.fileSystemInfo } : {}),
      webUrl: `https://web.example/${i.id}`,
      parentReference: {
        driveId: i.drive,
        ...(i.parent ? { id: i.parent, ...(withPath ? { path: this.pathOf(i.parent) } : {}) } : {}),
      },
      ...(i.remote ? { remoteItem: { id: 'elsewhere' } } : {}),
      ...(i.folder ? { folder: {} } : { file: { hashes: { quickXorHash: 'qx' } } }),
    };
  }

  private write(item: Item, data: Buffer): Response {
    item.data = data;
    item.version++;
    return json(this.meta(item));
  }

  private create(parent: string, name: string, data: Buffer, folder = false): Response {
    if (this.live(parent).some((i) => i.name.toLowerCase() === name.toLowerCase())) return fail(409, 'nameAlreadyExists');
    const item = this.add(name, folder ? null : '', parent);
    item.data = data;
    return json(this.meta(item), 201);
  }

  private session(done: (data: Buffer) => Response): Response {
    const url = `https://up.example/${this.uploads.size}`;
    this.uploads.set(url, { data: [], done });
    this.duringUpload?.();
    return json({ uploadUrl: url });
  }

  fetch: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const headers = Object.fromEntries(new Headers(init.headers as HeadersInit));
    const raw = init.body;
    const body = typeof raw === 'string' && headers['content-type'] === 'application/json' ? JSON.parse(raw) : raw;
    this.calls.push({ method, url, headers, body });

    if (url.host === 'login.microsoftonline.com') return this.token(new URLSearchParams(String(raw)));
    if (url.host !== 'graph.microsoft.com') return this.external(url, method, headers, raw);
    if (!headers.authorization?.startsWith('Bearer ')) return fail(401, 'unauthenticated');

    const path = url.pathname.slice('/v1.0'.length);
    let m: RegExpExecArray | null;
    if (path === '/me/drive') return json(this.drives.get('d1'));
    if (path === '/sites') return json({ value: this.sites.filter((s) => s.displayName.includes(url.searchParams.get('search')!) || s.name === url.searchParams.get('search')) });
    if ((m = /^\/sites\/([^/]+)\/(drives?)$/.exec(path))) {
      const found = [...this.drives.values()].filter((d) => d.site === m![1]);
      return json(m[2] === 'drive' ? found[0] : { value: found });
    }
    if (path.startsWith('/sites/')) {
      const site = this.sites.find((s) => `/sites/${s.path}` === path);
      return site ? json(site) : fail(404, 'itemNotFound');
    }
    if ((m = /^\/drives\/([^/]+)$/.exec(path))) {
      const drive = this.drives.get(decodeURIComponent(m[1]!));
      return json(drive ? { ...drive, driveType: this.driveType, quota: { used: 10, total: 100 } } : null);
    }
    if ((m = /^\/drives\/([^/]+)\/root$/.exec(path))) return json(this.meta(this.items.get(`${decodeURIComponent(m[1]!)}-root`)!));

    m = /^\/drives\/[^/]+\/items\/([^/:]+)(.*)$/.exec(path);
    if (!m) return fail(400, 'invalidRequest');
    const item = this.items.get(decodeURIComponent(m[1]!));
    if (item && m[2] === '/restore') {
      if (!item.deleted) return fail(400, 'invalidRequest');
      Object.assign(item, { deleted: false, name: body.name, parent: body.parentReference.id });
      return json(this.meta(item));
    }
    if (!item || item.deleted) return fail(404, 'itemNotFound');
    let rest = m[2]!;
    let query: RegExpExecArray | null;
    if ((query = /^\/search\(q='(.*)'\)$/.exec(rest))) {
      // 실제 Graph 처럼 경로 없이 돌려준다. 폴더 밖의 것과 다른 드라이브의 것도 섞는다.
      const wanted = decodeURIComponent(query[1]!).replaceAll("''", "'");
      const hits = [...this.items.values()].filter(
        (i) => i.parent && !i.deleted && (i.name.includes(wanted) || i.data.toString().includes(wanted)),
      );
      const foreign = { id: 'x', name: 'foreign', parentReference: { driveId: 'other', id: item.id } };
      return json({ value: [...hits.map((i) => this.meta(i, false)), foreign] });
    }

    // `:/이름/이름` 과 `:/이름:/동작`
    let byPath: RegExpExecArray | null;
    if ((byPath = /^:\/(.+?):\/(content|createUploadSession)$/.exec(rest))) {
      const name = decodeURIComponent(byPath[1]!);
      if (byPath[2] === 'content') return this.create(item.id, name, Buffer.from(raw as Uint8Array));
      return this.session((data) => this.create(item.id, name, data));
    }
    if (rest.startsWith(':/')) {
      let at: Item | undefined = item;
      for (const part of rest.slice(2).split('/').map(decodeURIComponent)) {
        at = at && !at.remote ? this.live(at.id).find((i) => i.name.toLowerCase() === part.toLowerCase()) : undefined;
      }
      return at ? json(this.meta(at)) : fail(404, 'itemNotFound');
    }

    const stale = headers['if-match'] !== undefined && headers['if-match'] !== `"c-${item.id},${item.version}"`;
    if (rest === '' && method === 'GET') return json(this.meta(item));
    if (rest === '' && method === 'DELETE') {
      item.deleted = true;
      return new Response(null, { status: 204 });
    }
    if (rest === '' && method === 'PATCH') {
      const parent = body.parentReference?.id ?? item.parent;
      const name = body.name ?? item.name;
      if (this.live(parent).some((i) => i !== item && i.name.toLowerCase() === name.toLowerCase())) return fail(409, 'nameAlreadyExists');
      Object.assign(item, { parent, name, ...(body.fileSystemInfo ? { fileSystemInfo: body.fileSystemInfo } : {}) });
      return json(this.meta(item));
    }
    if (rest === '/children' && method === 'GET') {
      // 두 개씩 끊어 다음 페이지를 따라가는지 본다.
      const skip = Number(url.searchParams.get('skip') ?? 0);
      const all = this.live(item.id);
      return json({
        value: all.slice(skip, skip + 2).map((i) => this.meta(i)),
        ...(skip + 2 < all.length ? { '@odata.nextLink': `${GRAPH}${path}?skip=${skip + 2}` } : {}),
      });
    }
    if (rest === '/children') return this.create(item.id, body.name, Buffer.alloc(0), true);
    if (rest === '/content' && method === 'GET') return new Response(null, { status: 302, headers: { location: `https://dl.example/${item.id}` } });
    if (rest === '/content') return stale ? fail(412, 'preconditionFailed') : this.write(item, Buffer.from(raw as Uint8Array));
    if (rest === '/createUploadSession') {
      if (stale) return fail(412, 'preconditionFailed');
      const version = item.version;
      return this.session((data) =>
        headers['if-match'] !== undefined && item.version !== version ? fail(409, 'resourceModified') : this.write(item, data),
      );
    }
    if (rest === '/copy') {
      this.create(body.parentReference.id, body.name, Buffer.from(item.data));
      return new Response(null, { status: 202, headers: { location: 'https://mon.example/1' } });
    }
    return fail(400, 'invalidRequest');
  };

  private external(url: URL, method: string, headers: Record<string, string>, raw: unknown): Response {
    if (headers.authorization) return fail(401, 'unauthenticated');
    if (url.host === 'dl.example') {
      const data = this.items.get(url.pathname.slice(1))!.data;
      const range = /^bytes=(\d+)-(\d*)$/.exec(headers.range ?? '');
      if (!range) return new Response(new Uint8Array(data));
      if (Number(range[1]) >= data.length) return fail(416, 'invalidRange');
      return new Response(new Uint8Array(data.subarray(Number(range[1]), range[2] ? Number(range[2]) + 1 : undefined)), { status: 206 });
    }
    if (url.host === 'mon.example') {
      const next = this.monitor.shift();
      return next ? json(next, 202) : new Response(null, { status: 303, headers: { location: `${GRAPH}/done` } });
    }
    const upload = this.uploads.get(url.toString());
    if (!upload || method !== 'PUT') return fail(404, 'itemNotFound');
    const [, from, to, total] = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(headers['content-range']!)!.map(Number);
    assert.equal(from, upload.data.reduce((n, b) => n + b.length, 0));
    upload.data.push(Buffer.from(raw as Uint8Array));
    return to! + 1 < total! ? json({ nextExpectedRanges: [`${to! + 1}-`] }, 202) : upload.done(Buffer.concat(upload.data));
  }

  private token(params: URLSearchParams): Response {
    const grant = params.get('grant_type');
    if (grant === 'refresh_token' && params.get('refresh_token') !== this.refreshToken) return json({ error: 'invalid_grant' }, 400);
    if (grant === 'refresh_token' && this.rotate) this.refreshToken = this.rotate;
    const claims = Buffer.from(JSON.stringify({ preferred_username: this.email })).toString('base64url');
    return json({ access_token: 'at', expires_in: 3600, refresh_token: this.refreshToken, scope: this.scope, id_token: `h.${claims}.s` });
  }
}

const adapter = (
  graph: FakeGraph,
  root = { driveId: 'd1', folderId: 'd1-root', name: 'OneDrive' },
  trash = new TrashStore(new MemoryBlobStore()),
) => new OneDriveAdapter({ root, accessToken: async () => 'at', trash, fetch: graph.fetch, sleep: async () => {} });

test('stat 과 readdir: 경로, 대소문자, NFD 이름, 여러 페이지', async () => {
  const graph = new FakeGraph();
  const dir = graph.add('문서', null);
  graph.add('A.md', 'hello', dir.id);
  graph.add('b.md', '', dir.id);
  graph.add('회의.md'.normalize('NFD'), 'nfd', dir.id);
  const fs = adapter(graph);

  const stat = await fs.stat('/문서/a.md');
  assert.equal(stat.name, 'A.md');
  assert.equal(stat.size, 5);
  assert.deepEqual(stat.hash, { algorithm: 'quickxor', value: 'qx' });
  assert.equal((await fs.stat('/')).name, '');
  assert.equal((await fs.readdir('/문서')).length, 3);
  assert.equal(text(await fs.read('/문서/회의.md')), 'nfd');
  await assert.rejects(fs.stat('/문서/없음'), code('ENOENT'));
  await assert.rejects(fs.stat('/문서/A.md/x'), code('ENOTDIR'));
  await assert.rejects(fs.readdir('/문서/A.md'), code('ENOTDIR'));
});

test('폴더를 루트로 두면 그 아래만 본다', async () => {
  const graph = new FakeGraph();
  const dir = graph.add('프로젝트', null);
  graph.add('안.txt', 'in', dir.id);
  graph.add('밖.txt', 'out');
  const fs = adapter(graph, { driveId: 'd1', folderId: dir.id, name: 'OneDrive/프로젝트' });
  assert.deepEqual((await fs.readdir('/')).map((s) => s.name), ['안.txt']);
  await assert.rejects(fs.stat('/밖.txt'), code('ENOENT'));
});

test('read 는 범위를 받고 다운로드 주소에 토큰을 싣지 않는다', async () => {
  const graph = new FakeGraph();
  graph.add('a.txt', '0123456789');
  graph.add('empty', '');
  const fs = adapter(graph);
  assert.equal(text(await fs.read('/a.txt')), '0123456789');
  assert.equal(text(await fs.read('/a.txt', 2, 3)), '234');
  assert.equal(text(await fs.read('/a.txt', 8)), '89');
  assert.equal((await fs.read('/a.txt', 20, 3)).length, 0);
  assert.equal((await fs.read('/a.txt', 0, 0)).length, 0);
  assert.equal((await fs.read('/empty')).length, 0);
  assert.ok(graph.calls.filter((c) => c.url.host === 'dl.example').every((c) => !c.headers.authorization));
});

test('write, create, mkdir', async () => {
  const graph = new FakeGraph();
  const fs = adapter(graph);
  await fs.mkdir('/d');
  await assert.rejects(fs.mkdir('/D'), code('EEXIST'));
  await assert.rejects(fs.mkdir('/'), code('EEXIST'));
  await fs.write('/d/a.txt', bytes('one'));
  await fs.write('/d/a.txt', bytes('two'));
  const d = graph.live().find((i) => i.name === 'd')!;
  assert.equal(graph.content('a.txt', d.id), 'two');
  await assert.rejects(fs.write('/d', bytes('x')), code('EISDIR'));
  await assert.rejects(fs.write('/no/a.txt', bytes('x')), code('ENOENT'));
  await assert.rejects(fs.create('/d/a.txt', bytes('x'), true), code('EEXIST'));
  assert.equal((await fs.create('/d/a.txt', undefined, false)).size, 3);
  await fs.create('/d/new', undefined, true);
  await assert.rejects(fs.create('/d/a:b', undefined, true), code('EINVAL'));
  await assert.rejects(fs.create('/d/끝.', undefined, true), code('EINVAL'));
});

test('if_version 쓰기는 업로드 세션에 if-match 를 싣는다', async () => {
  const graph = new FakeGraph();
  graph.add('보고서.md', 'v1');
  const fs = adapter(graph);
  const { version } = await fs.stat('/보고서.md');
  graph.calls.length = 0;
  const result = await fs.write('/보고서.md', bytes('v2'), version);
  assert.equal(result.conflict, undefined);
  assert.equal(graph.content('보고서.md'), 'v2');
  const session = graph.calls.find((c) => c.url.pathname.endsWith('/createUploadSession'))!;
  assert.equal(session.headers['if-match'], version);
  assert.ok(!graph.calls.some((c) => c.method === 'PUT' && c.url.pathname.endsWith('/content')));

  // 옛 판으로 쓰면 원본을 두고 복사본을 만든다.
  const conflicted = await fs.write('/보고서.md', bytes('mine'), version);
  assert.deepEqual(conflicted.conflict, { path: '/보고서.md', copyPath: '/보고서 (1).md' });
  assert.equal(graph.content('보고서.md'), 'v2');
  assert.equal(graph.content('보고서 (1).md'), 'mine');
  assert.equal((await fs.write('/보고서.md', bytes('again'), version)).conflict?.copyPath, '/보고서 (2).md');
});

test('업로드 중에 바뀌어도, 빈 내용이어도 충돌은 복사본이 된다', async () => {
  const graph = new FakeGraph();
  const file = graph.add('a.md', 'v1');
  const fs = adapter(graph);
  const { version } = await fs.stat('/a.md');
  graph.duringUpload = () => {
    graph.duringUpload = undefined;
    file.data = Buffer.from('theirs');
    file.version++;
  };
  assert.equal((await fs.write('/a.md', bytes('mine'), version)).conflict?.copyPath, '/a (1).md');
  assert.equal(graph.content('a.md'), 'theirs');
  assert.equal((await fs.write('/a.md', bytes(''), version)).conflict?.copyPath, '/a (2).md');
  assert.equal(graph.content('a.md'), 'theirs');
  assert.equal((await fs.write('/a.md', bytes(''), (await fs.stat('/a.md')).version)).conflict, undefined);
  assert.equal(graph.content('a.md'), '');
});

test('exec 안에서 읽은 판으로 충돌을 가린다', async () => {
  const graph = new FakeGraph();
  const file = graph.add('a.md', 'v1');
  const shell = new ShellFs(staticMounts({ O: adapter(graph) }));
  await shell.read(resolvePath('O:/a.md'));
  file.version++;
  const result = await shell.write(resolvePath('O:/a.md'), bytes('mine'));
  assert.equal(result.conflict?.copyPath, 'O:/a (1).md');
});

test('큰 파일은 조각으로 올리고 조각에는 토큰을 싣지 않는다', async () => {
  assert.equal(CHUNK % (320 * 1024), 0);
  const graph = new FakeGraph();
  const fs = adapter(graph);
  const big = new Uint8Array(SIMPLE_UPLOAD_LIMIT + 7).fill(65);
  await fs.write('/big', big);
  await fs.write('/big', big);
  assert.equal(graph.live()[0]!.data.length, big.length);
  const chunks = graph.calls.filter((c) => c.url.host === 'up.example');
  assert.equal(chunks.length, 4);
  assert.ok(chunks.every((c) => !c.headers.authorization));
});

test('rename: 옮기기, 대소문자 바꾸기, replace', async () => {
  const graph = new FakeGraph();
  const dir = graph.add('d', null);
  graph.add('a.txt', 'A');
  const old = graph.add('b.txt', 'B');
  const fs = adapter(graph);

  await fs.rename('/a.txt', '/A.txt');
  assert.deepEqual(graph.names(), ['A.txt', 'b.txt', 'd']);
  await assert.rejects(fs.rename('/A.txt', '/b.txt'), code('EEXIST'));
  await assert.rejects(fs.rename('/A.txt', '/d', true), code('EISDIR'));
  await assert.rejects(fs.rename('/d', '/D/inner'), code('EINVAL'));
  await assert.rejects(fs.rename('/', '/x'), code('EPERM'));
  await fs.rename('/A.txt', '/b.txt', true);
  assert.deepEqual(graph.names(), ['b.txt', 'd']);
  assert.equal(graph.content('b.txt'), 'A');
  assert.equal(old.deleted, true);
  await fs.rename('/b.txt', '/d/c.txt');
  assert.deepEqual(graph.names(dir.id), ['c.txt']);
});

test('replace 에서 옮기기가 실패하면 대상의 이름을 되돌린다', async () => {
  const graph = new FakeGraph();
  const source = graph.add('a', 'A');
  const target = graph.add('b', 'B');
  const real = graph.fetch;
  graph.fetch = async (input, init) =>
    init?.method === 'PATCH' && String(input).endsWith(`/items/${source.id}`) ? fail(423, 'resourceLocked') : real(input, init);
  await assert.rejects(adapter(graph).rename('/a', '/b', true), code('EACCES'));
  assert.equal(target.name, 'b');
  assert.equal(target.deleted, false);
});

test('unlink 와 rmdir 은 DELETE(휴지통)만 쓴다', async () => {
  const graph = new FakeGraph();
  const dir = graph.add('d', null);
  graph.add('a', 'x', dir.id);
  const fs = adapter(graph);
  await assert.rejects(fs.unlink('/d'), code('EISDIR'));
  await assert.rejects(fs.rmdir('/d'), code('ENOTEMPTY'));
  await assert.rejects(fs.rmdir('/d/a'), code('ENOTDIR'));
  await assert.rejects(fs.rmdir('/'), code('EPERM'));
  await fs.unlink('/d/a');
  await fs.rmdir('/d');
  assert.deepEqual(graph.names(), []);
  assert.equal(graph.calls.filter((c) => c.method === 'DELETE').length, 2);
});

test('소스에 영구 삭제와 권한 호출이 없다', async () => {
  for (const file of ['store/trash.ts', 'adapters/onedrive/client.ts', 'adapters/onedrive/index.ts', 'mounts/microsoft.ts']) {
    const source = await readFile(new URL(`../src/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /permanentDelete|\/permissions|\/invite|createLink/);
  }
});

test('copy 는 진행 주소를 기다린다', async () => {
  const graph = new FakeGraph();
  graph.add('a', 'A');
  const fs = adapter(graph);
  graph.monitor = [{ status: 'notStarted' }, { status: 'inProgress' }, { status: 'completed' }];
  assert.equal((await fs.copy('/a', '/b')).name, 'b');
  assert.equal(graph.calls.filter((c) => c.url.host === 'mon.example').length, 3);
  // 303 으로 끝나는 꼴.
  await fs.copy('/a', '/c');
  await assert.rejects(fs.copy('/a', '/b'), code('EEXIST'));
  graph.monitor = [{ status: 'failed', error: { code: 'quotaLimitReached' } }];
  await assert.rejects(fs.copy('/a', '/d'), code('EQUOTA'));
  graph.monitor = Array.from({ length: 100 }, () => ({ status: 'inProgress' }));
  await assert.rejects(fs.copy('/a', '/e'), code('ENOTSUP'));
});

test('symlink 는 ENOTSUP 이고 바로가기는 빈 폴더로 보이지 않는다', async () => {
  const graph = new FakeGraph();
  graph.add('shared', null, 'd1-root', { remote: true });
  const fs = adapter(graph);
  await assert.rejects(fs.symlink('/a', '/b'), code('ENOTSUP'));
  await assert.rejects(fs.readlink('/shared'), code('ENOTSUP'));
  assert.equal((await fs.stat('/shared')).kind, 'symlink');
  await assert.rejects(fs.readdir('/shared'), code('ENOTSUP'));
  await assert.rejects(fs.stat('/shared/x'), code('ENOTSUP'));
});

test('바로가기의 대상을 읽지 못해도 ls -l, find, cp -r 이 나머지 항목을 처리한다', async () => {
  const graph = new FakeGraph();
  const dir = graph.add('d', null);
  graph.add('a.txt', 'a', dir.id);
  graph.add('m-shared', null, dir.id, { remote: true });
  graph.add('z.txt', 'z', dir.id);
  const options = { mounts: staticMounts({ O: adapter(graph) }), registry: createRegistry(), cwd: resolvePath('O:/') };
  const sh = async (command: string) => {
    const result = await exec(command, options, 'posix');
    return { out: text(result.stdout), err: result.stderr, exit: result.exitCode };
  };
  const lines = (out: string) => out.trimEnd().split('\n');

  const ls = await sh('ls -l d');
  assert.equal(ls.exit, 0, ls.err);
  assert.deepEqual(lines(ls.out).slice(1).map((l) => l.split(' ').at(-1)), ['a.txt', 'm-shared', 'z.txt']);
  assert.match(ls.out, /^l.* m-shared$/m);

  const listed = await sh('find d -mindepth 1 -ls');
  assert.equal(listed.exit, 0, listed.err);
  assert.deepEqual(lines(listed.out).map((l) => l.split(' ').at(-1)), ['d/a.txt', 'd/m-shared', 'd/z.txt']);
  const printed = await sh("find d -mindepth 1 -printf '%f[%l]\\n'");
  assert.deepEqual([printed.out, printed.exit], ['a.txt[]\nm-shared[]\nz.txt[]\n', 0]);

  // 고를 수 없는 것과 복사하지 못한 것은 알리고 이어간다.
  const named = await sh("find d -lname x -print -o -name '*.txt' -print");
  assert.deepEqual([named.out, named.exit], ['d/a.txt\nd/z.txt\n', 1]);
  const read = await sh('readlink d/m-shared d/m-shared');
  assert.equal(read.exit, 1);
  assert.equal(read.err.match(/^readlink: d\/m-shared: Operation not supported$/gm)?.length, 2);
  const cp = await sh('cp -r d e');
  assert.equal(cp.exit, 1);
  assert.match(cp.err, /m-shared: Operation not supported/);
  assert.equal((await sh('ls e')).out, 'a.txt\nz.txt\n');

  // 같은 exec 에서 먼저 읽은 파일이 있어도 바로가기 이름을 바꾼다.
  const mv = await sh('cat d/a.txt && mv d/m-shared d/n-shared && ls d');
  assert.deepEqual([mv.out, mv.exit], ['aa.txt\nn-shared\nz.txt\n', 0], mv.err);
});

test('루트: 내 원드라이브, 문서 라이브러리의 id, 주소, 이름', async () => {
  const graph = new FakeGraph();
  const dir = graph.add('설계', null, 'b!lib-root');
  const provider = new MicrosoftProvider(graph.fetch);
  const resolve = (drive?: string, folder?: string) => provider.resolveRoot('at', { drive, folder });

  assert.deepEqual(await resolve(), { driveId: 'd1', folderId: 'd1-root', name: 'OneDrive' });
  assert.deepEqual(await resolve('b!lib', '/설계'), { driveId: 'b!lib', folderId: dir.id, name: '문서/설계' });
  const url = 'https://contoso.sharepoint.com/sites/team/Shared%20Documents/Forms/AllItems.aspx';
  assert.equal((await resolve(url)).driveId, 'b!lib');
  assert.equal((await resolve('팀 사이트/디자인')).driveId, 'b!design');
  assert.equal((await resolve('팀 사이트')).name, '팀 사이트/문서');
  await assert.rejects(resolve('팀 사이트/없음'), code('ENOENT'));
  await assert.rejects(resolve('https://contoso.sharepoint.com/sites/team/none'), code('ENOENT'));
  await assert.rejects(resolve('b!lib', '/없음'), code('ENOENT'));
});

test('common 동의로 마운트 행이 생기고 교체된 갱신 토큰이 ifMatch 로 저장된다', async (t) => {
  const graph = new FakeGraph();
  graph.add('a.txt', 'hi');
  t.mock.method(globalThis, 'fetch', graph.fetch);
  const blobs = new MemoryBlobStore();
  const services = createServices(blobs);
  const user = { sub: '1', email: graph.email };

  const { loginUrl } = await services.mounts.request(user, { service: 'onedrive' });
  const consent = new URL(loginUrl);
  assert.equal(consent.pathname, '/common/oauth2/v2.0/authorize');
  assert.equal(consent.searchParams.get('redirect_uri'), 'https://cfs.example/mount/onedrive/callback');
  for (const scope of ['Files.ReadWrite.All', 'Sites.ReadWrite.All', 'offline_access']) {
    assert.ok(consent.searchParams.get('scope')!.split(' ').includes(scope), scope);
  }

  const query = new URLSearchParams({ code: 'c', state: consent.searchParams.get('state')! });
  const res = await mountRoutes(services.mounts).request(`/onedrive/callback?${query}`);
  assert.equal(res.status, 200);
  const store = new MountStore(blobs);
  const table = await store.readUser(user.sub);
  assert.equal(table.mounts.O!.service, 'onedrive');
  assert.deepEqual(table.mounts.O!.root, { driveId: 'd1', folderId: 'd1-root', name: 'OneDrive' });
  const key = table.mounts.O!.account;
  assert.equal(await store.refreshToken(user.sub, key), 'rt-1');

  // 갱신이 새 토큰을 주는 사이에 다른 요청이 표를 바꾼다. 둘 다 남아야 한다.
  graph.rotate = 'rt-2';
  const put = blobs.put.bind(blobs);
  const conditions: (string | null)[] = [];
  t.mock.method(blobs, 'put', async (path: string, value: string, ifMatch: string | null) => {
    conditions.push(ifMatch);
    if (conditions.length === 1) {
      const current = JSON.parse((await blobs.get(path))!.text);
      await put(path, JSON.stringify({ ...current, defaultDrive: 'O' }), ifMatch);
    }
    return put(path, value, ifMatch);
  });
  const fs = await services.mountTable(user).get('O');
  assert.equal(text(await fs!.read('/a.txt')), 'hi');
  assert.equal(conditions.length, 2);
  assert.ok(conditions.every((c) => c !== null) && conditions[0] !== conditions[1]);
  assert.equal((await store.readUser(user.sub)).defaultDrive, 'O');
  assert.equal(await store.refreshToken(user.sub, key), 'rt-2');
});

test('권한을 빼고 동의하면 거절하고, 취소된 토큰은 undefined 다', async () => {
  const graph = new FakeGraph();
  const provider = new MicrosoftProvider(graph.fetch);
  graph.scope = 'openid profile';
  await assert.rejects(provider.exchange('c', 'https://cfs.example/cb'), code('EACCES'));
  assert.equal(await provider.refresh('revoked'), undefined);
  assert.equal(await provider.canAccess('at', { driveId: 'd1', folderId: 'd1-root', name: 'x' }), true);
  assert.equal(await provider.canAccess('at', { driveId: 'd1', folderId: 'gone', name: 'x' }), false);
});

test('지운 것은 기록되고 trash_list 가 마운트 루트 아래의 것만 보여 준다', async () => {
  const graph = new FakeGraph();
  const dir = graph.add('프로젝트 A', null);
  const sub = graph.add('sub', null, dir.id);
  const a = graph.add('a.txt', 'A', sub.id);
  graph.add('밖.txt', 'out');
  const trash = new TrashStore(new MemoryBlobStore());
  const whole = adapter(graph, undefined, trash);
  const mounted = adapter(graph, { driveId: 'd1', folderId: dir.id, name: 'OneDrive/프로젝트 A' }, trash);

  await mounted.unlink('/SUB/A.TXT');
  await mounted.rmdir('/sub');
  await whole.unlink('/밖.txt');

  const listed = await mounted.trash_list();
  assert.deepEqual(listed.map((e) => e.originalPath), ['/sub', '/sub/a.txt']);
  assert.equal(listed[1]!.id, a.id);
  assert.equal(listed[1]!.name, 'a.txt');
  assert.ok(listed[1]!.trashedAt);
  assert.deepEqual((await whole.trash_list()).map((e) => e.originalPath), ['/밖.txt', '/프로젝트 A/sub', '/프로젝트 A/sub/a.txt']);

  // 상위 폴더가 휴지통에 있으면 되돌리지 않는다.
  await assert.rejects(mounted.restore(a.id), code('ENOENT'));
  await mounted.restore(sub.id);
  assert.equal((await mounted.restore(a.id)).name, 'a.txt');
  assert.equal(text(await mounted.read('/sub/a.txt')), 'A');
  assert.deepEqual(await mounted.trash_list(), []);
  await assert.rejects(mounted.restore(a.id), code('ENOENT'));
  // 마운트 밖의 기록은 id 를 알아도 되돌리지 않는다.
  await assert.rejects(mounted.restore((await whole.trash_list())[0]!.id), code('ENOENT'));
});

test('replace 로 밀려난 파일은 원래 이름으로 기록되고 복원된다', async () => {
  const graph = new FakeGraph();
  graph.add('a', 'A');
  const old = graph.add('b', 'B');
  const fs = adapter(graph);
  await fs.rename('/a', '/b', true);
  assert.deepEqual((await fs.trash_list()).map((e) => [e.name, e.originalPath]), [['b', '/b']]);
  await assert.rejects(fs.restore(old.id), code('EEXIST'));
  await fs.rename('/b', '/c');
  assert.equal((await fs.restore(old.id)).name, 'b');
  assert.equal(graph.content('b'), 'B');
});

test('삭제가 실패하거나 기록하지 못하면 휴지통 기록과 파일이 어긋나지 않는다', async () => {
  const graph = new FakeGraph();
  const file = graph.add('a', 'A');
  const real = graph.fetch;
  graph.fetch = async (input, init) => (init?.method === 'DELETE' ? fail(423, 'resourceLocked') : real(input, init));
  const trash = new TrashStore(new MemoryBlobStore());
  const fs = adapter(graph, undefined, trash);
  await assert.rejects(fs.unlink('/a'), code('EACCES'));
  assert.deepEqual(await fs.trash_list(), []);

  graph.fetch = real;
  trash.add = async () => {
    throw new Error('blob down');
  };
  await assert.rejects(adapter(graph, undefined, trash).unlink('/a'), /blob down/);
  assert.equal(file.deleted, false);
});

test('회사 계정과 SharePoint 의 복원은 ENOTSUP 이고 기록은 남는다', async () => {
  for (const driveType of ['business', 'documentLibrary']) {
    const graph = new FakeGraph();
    graph.driveType = driveType;
    const file = graph.add('a', 'A');
    const fs = adapter(graph);
    await fs.unlink('/a');
    await assert.rejects(fs.restore(file.id), code('ENOTSUP'));
    assert.equal((await fs.trash_list()).length, 1);
    assert.ok(!graph.calls.some((c) => c.url.pathname.endsWith('/restore')));
  }
});

test('search 는 폴더 아래의 것만 경로와 함께 준다', async () => {
  const graph = new FakeGraph();
  const dir = graph.add('d', null);
  const sub = graph.add('sub', null, dir.id);
  graph.add('안.txt', "it's here", sub.id);
  graph.add('밖.txt', "it's here");
  const fs = adapter(graph);
  assert.deepEqual((await fs.search('/d', "it's")).map((h) => h.path), ['/d/sub/안.txt']);
  assert.deepEqual((await fs.search('/', "it's")).map((h) => h.path).sort(), ['/d/sub/안.txt', '/밖.txt']);
  await assert.rejects(fs.search('/', ' '), code('EINVAL'));
  await assert.rejects(fs.search('/밖.txt', 'x'), code('ENOTDIR'));
});

test('search 는 id 의 대소문자가 응답마다 달라도 찾는다', async () => {
  const graph = new FakeGraph();
  const sub = graph.add('sub', null);
  graph.add('CONTEXT.md', '');
  graph.add('CONTEXT-2.md', '', sub.id);
  const http: typeof fetch = async (input, init) => {
    const res = await graph.fetch(input, init);
    if (!String(input).includes('/search(')) return res;
    const body: any = await res.json();
    for (const { parentReference: at } of body.value) {
      at.driveId = at.driveId.toUpperCase();
      at.id = at.id.toUpperCase();
    }
    return json(body);
  };
  // 가짜 Graph 는 id 를 그대로 찾으므로 부모 조회만 원래 표기로 되돌린다.
  const lower: typeof fetch = (input, init) => http(String(input).replace(sub.id.toUpperCase(), sub.id), init);
  const root = { driveId: 'd1', folderId: 'd1-root', name: 'OneDrive' };
  const fs = new OneDriveAdapter({ root, accessToken: async () => 'at', trash: new TrashStore(new MemoryBlobStore()), fetch: lower });
  assert.deepEqual((await fs.search('/', 'CONTEXT')).map((h) => h.path).sort(), ['/CONTEXT.md', '/sub/CONTEXT-2.md']);
});

// 배포본의 개인 원드라이브에서 본 모양이다. 드라이브 루트 바로 아래의 항목만 부모 id 가 root 의 id 와 다르다.
for (const [how, alias] of [['다른 id 로도 받을 수 있을 때', true], ['다른 id 로는 받을 수 없을 때', false], ['부모 id 가 없을 때', undefined]] as const) {
  test(`search 는 루트 바로 아래의 항목도 찾는다: ${how}`, async () => {
    const graph = new FakeGraph();
    const dir = graph.add('memory', null);
    graph.add('memory.md', '', dir.id);
    graph.add('memory-top.md', '');
    const other = graph.add('other', null);
    graph.add('memory-other.md', '', other.id);
    const http: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/items/ROOT-ALIAS')) return alias ? graph.fetch(url.replace('ROOT-ALIAS', 'd1-root'), init) : json({ error: { code: 'itemNotFound' } }, 404);
      const res = await graph.fetch(input, init);
      if (!url.includes('/search(')) return res;
      const body: any = await res.json();
      for (const { parentReference: at } of body.value) {
        at.driveId = at.driveId.toUpperCase();
        if (at.id === 'd1-root') at.id = alias === undefined ? undefined : 'ROOT-ALIAS';
      }
      return json(body);
    };
    const root = { driveId: 'd1', folderId: 'd1-root', name: 'OneDrive' };
    const fs = new OneDriveAdapter({ root, accessToken: async () => 'at', trash: new TrashStore(new MemoryBlobStore()), fetch: http });
    const found = async (path: string) => (await fs.search(path, 'memory')).map((h) => h.path).sort();
    assert.deepEqual(await found('/'), ['/memory', '/memory-top.md', '/memory/memory.md', '/other/memory-other.md']);
    // 하위 폴더에서 찾을 때 루트의 항목이 섞이지 않는다.
    assert.deepEqual(await found('/memory'), ['/memory/memory.md']);
  });
}

test('quota, url, export, text', async () => {
  const graph = new FakeGraph();
  const file = graph.add('a.txt', 'A');
  const docx = zipSync({ 'word/document.xml': strToU8('<w:document><w:p><w:r><w:t>본문</w:t></w:r></w:p></w:document>') });
  graph.add('a.docx', '').data = Buffer.from(docx);
  const fs = adapter(graph);
  assert.deepEqual(await fs.quota(), { used: 10, total: 100 });
  assert.equal(await fs.url('/a.txt'), `https://web.example/${file.id}`);
  await assert.rejects(fs.export('/a.txt', 'pdf'), code('EINVAL'));
  assert.equal((await fs.text('/a.docx')).text, '본문');
  await assert.rejects(fs.text('/a.txt'), code('EINVAL'));
});

test('upload_url 은 업로드 세션 주소와 필요한 헤더를 준다', async () => {
  const graph = new FakeGraph();
  graph.add('a.txt', 'A');
  const fs = adapter(graph);
  const made = await fs.upload_url('/new.bin', 3);
  assert.deepEqual(made.headers, { 'content-range': 'bytes 0-2/3' });
  await graph.fetch(made.url, { method: made.method, headers: made.headers, body: bytes('xyz') });
  assert.equal(graph.content('new.bin'), 'xyz');
  const replaced = await fs.upload_url('/a.txt');
  assert.equal(replaced.headers, undefined);
  assert.match(replaced.note!, /Content-Range/);
  await assert.rejects(fs.upload_url('/a.txt', 0), code('EINVAL'));
  await assert.rejects(fs.upload_url('/a.txt', -1), code('EINVAL'));
  await assert.rejects(fs.upload_url('/', 1), code('EISDIR'));
});

test('utimens 는 fileSystemInfo 만 바꾼다', async () => {
  const graph = new FakeGraph();
  graph.add('a', 'x');
  const fs = adapter(graph);
  await fs.utimens('/a', '2020-01-01T00:00:00Z');
  assert.equal((await fs.stat('/a')).mtime, '2020-01-01T00:00:00.000Z');
  assert.equal(graph.content('a'), 'x');
});

function removedTree() {
  const graph = new FakeGraph();
  const sub = graph.add('sub', null);
  const early = graph.add('early.md', 'E', sub.id);
  graph.add('a.md', 'A', sub.id);
  const deep = graph.add('deep', null, sub.id);
  const c = graph.add('c.md', 'C', deep.id);
  const secret = graph.add('_secret', null, sub.id);
  graph.add('s.md', 'S', secret.id);
  const drive = adapter(graph);
  const run = async (command: string, ops: Parameters<typeof staticMounts>[0][string] = drive) => {
    const options = { mounts: staticMounts({ O: ops }), registry: createRegistry(), cwd: resolvePath('O:/') };
    const result = await exec(command, options, 'posix');
    return { ...result, out: text(result.stdout) };
  };
  /** 지정한 항목의 복원만 실패하는 드라이브. 휴지통 기록은 같이 쓴다. */
  const breakRestore = (id: string) => {
    const failing: typeof fetch = async (input, init) =>
      String(input).endsWith(`/items/${id}/restore`) ? fail(423, 'resourceLocked') : graph.fetch(input, init);
    return adapter(Object.assign(Object.create(graph), { fetch: failing }), undefined, (drive as any).log);
  };
  return { graph, sub, early, deep, c, secret, drive, run, breakRestore };
}

test('rm -r 한 폴더를 복원하면 안의 항목도 돌아오고, 먼저 따로 지운 것은 남는다', async () => {
  const { graph, sub, early, deep, secret, run } = removedTree();
  assert.equal((await run('rm O:/sub/early.md; rm -r O:/sub')).exitCode, 0);
  const result = await run('cfs restore O:/sub');
  assert.deepEqual([result.out, result.stderr, result.exitCode], ['restored O:/sub\n', '', 0]);
  assert.deepEqual(graph.names(sub.id), ['_secret', 'a.md', 'deep']);
  assert.deepEqual(graph.names(deep.id), ['c.md']);
  assert.deepEqual(graph.names(secret.id), ['s.md']);
  assert.equal(early.deleted, true);
  assert.equal((await run('cfs trash ls O:')).out.split('\n').filter(Boolean).length, 1);
});

test('함께 지운 항목을 되돌리지 못하면 남은 것과 id 를 알리고, 그 id 로 마저 복원한다', async () => {
  const { graph, deep, c, run, breakRestore, drive } = removedTree();
  await run('rm -r O:/sub');
  const broken = breakRestore(deep.id);
  const result = await run('cfs restore O:/sub', broken);
  assert.equal(result.out, 'restored O:/sub\n');
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, new RegExp(`${deep.id} .* O:/sub/deep: Graph 423: resourceLocked\n${c.id} .* O:/sub/deep/c.md: its parent folder was not restored`));
  assert.ok(graph.names('d1-root').includes('sub'));

  const rest = await run(`cfs restore ${deep.id}`, drive);
  assert.deepEqual([rest.stderr, rest.exitCode], ['', 0]);
  assert.deepEqual(graph.names(deep.id), ['c.md']);
});

test('hide_private 에서는 남은 숨긴 항목의 이름을 밝히지 않는다', async () => {
  const { secret, run, breakRestore } = removedTree();
  await run('rm -r O:/sub');
  const result = await run('cfs restore O:/sub --json', hidePrivate(breakRestore(secret.id), 'O'));
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /some hidden items/);
  assert.doesNotMatch(result.out + result.stderr, /_secret|s\.md/);
  assert.deepEqual(JSON.parse(result.out).remaining, []);
  assert.doesNotMatch((await run('cfs trash ls O:', hidePrivate(breakRestore(secret.id), 'O'))).out, /_secret|s\.md/);
});

test('재귀 탐색은 폴더마다 목록 요청 하나만 쓰고, 옮긴 뒤에는 경로를 다시 묻는다', async () => {
  const graph = new FakeGraph();
  const a = graph.add('a', null);
  for (const name of ['b', 'c']) graph.add('f.txt', '1', graph.add(name, null, a.id).id);
  const adapter = new OneDriveAdapter({
    root: { name: 'OneDrive', driveId: 'd1', folderId: 'd1-root' },
    accessToken: async () => 'token',
    trash: new TrashStore(new MemoryBlobStore()),
    fetch: graph.fetch,
  });
  await adapter.readdir('/a');
  const before = graph.calls.length;
  await adapter.readdir('/a/b');
  await adapter.readdir('/a/c');
  assert.equal(graph.calls.length - before, 2);
  await adapter.rename('/a/b', '/a/moved');
  await assert.rejects(adapter.readdir('/a/b'), code('ENOENT'));
});
