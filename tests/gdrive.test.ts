import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { GoogleDriveAdapter } from '../src/adapters/gdrive/index.js';
import { staticMounts, ShellFs } from '../src/shell/fs.js';
import { isVfsError } from '../src/vfs/errors.js';
import { resolvePath } from '../src/vfs/path.js';

const FOLDER = 'application/vnd.google-apps.folder';
const SHORTCUT = 'application/vnd.google-apps.shortcut';
const DOC = 'application/vnd.google-apps.document';
const SHEET = 'application/vnd.google-apps.spreadsheet';
const SLIDES = 'application/vnd.google-apps.presentation';

interface File {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  data: Buffer;
  version: number;
  trashed: boolean;
  target?: string;
  canEdit: boolean;
}

/** 어댑터가 부르는 만큼만 흉내 내는 Drive API. */
class FakeDrive {
  files = new Map<string, File>();
  calls: { method: string; url: URL }[] = [];
  private next = 0;
  private sessions = new Map<string, (data: Buffer) => File>();

  constructor() {
    this.add('', FOLDER, undefined, { id: 'root' });
  }

  add(name: string, mimeType: string, parent = 'root', extra: Partial<File> & { text?: string } = {}): File {
    const { text, ...rest } = extra;
    const file: File = {
      id: `id${String(++this.next).padStart(8, '0')}`,
      name,
      mimeType,
      parents: name ? [parent] : [],
      data: Buffer.from(text ?? ''),
      version: 1,
      trashed: false,
      canEdit: true,
      ...rest,
    };
    this.files.set(file.id, file);
    return file;
  }

  live(parent: string): string[] {
    return [...this.files.values()].filter((f) => f.parents.includes(parent) && !f.trashed).map((f) => f.name);
  }

  private meta(f: File) {
    const native = f.mimeType.startsWith('application/vnd.google-apps.');
    return {
      id: f.id,
      name: f.name,
      mimeType: f.mimeType,
      parents: f.parents,
      version: String(f.version),
      trashed: f.trashed,
      createdTime: '2026-01-01T00:00:00.000Z',
      modifiedTime: '2026-01-02T00:00:00.000Z',
      capabilities: { canEdit: f.canEdit },
      ...(native ? {} : { size: String(f.data.length), md5Checksum: `md5-${f.version}` }),
      ...(f.target ? { shortcutDetails: { targetId: f.target } } : {}),
    };
  }

  fetch = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    this.calls.push({ method, url });
    const headers = init.headers as Record<string, string>;
    assert.equal(headers.authorization, 'Bearer token');
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const fail = (status: number, reason: string) => json({ error: { message: reason, errors: [{ reason }] } }, status);
    const upload = url.pathname.startsWith('/upload/');
    const [id, action] = url.pathname.replace(/^(\/upload)?\/drive\/v3\/files\/?/, '').split('/');
    const file = id ? this.files.get(id) : undefined;

    if (method === 'PUT') return json(this.meta(this.sessions.get(url.searchParams.get('upload_id')!)!(Buffer.from(init.body as Uint8Array))));
    if (id && !file) return fail(404, 'notFound');

    if (upload && url.searchParams.get('uploadType') === 'resumable') {
      const metadata = JSON.parse(init.body as string);
      const session = `s${++this.next}`;
      this.sessions.set(session, (data) => {
        if (!file) return this.add(metadata.name, metadata.mimeType, metadata.parents[0], { data });
        file.data = data;
        file.version++;
        return file;
      });
      return new Response('', { headers: { location: `${url.origin}${url.pathname}?upload_id=${session}` } });
    }
    if (upload && method === 'PATCH') {
      file!.data = Buffer.from(init.body as Uint8Array);
      file!.version++;
      return json(this.meta(file!));
    }
    if (upload) {
      const boundary = /boundary=(.+)$/.exec(headers['content-type']!)![1]!;
      const [, head, body] = Buffer.from(init.body as Uint8Array).toString('latin1').split(`--${boundary}`);
      const value = (part: string) => part.slice(part.indexOf('\r\n\r\n') + 4, -2);
      const metadata = JSON.parse(Buffer.from(value(head!), 'latin1').toString());
      const data = Buffer.from(value(body!), 'latin1');
      return json(this.meta(this.add(metadata.name, metadata.mimeType, metadata.parents[0], { data })));
    }
    if (action === 'export') {
      const type = url.searchParams.get('mimeType');
      return new Response(`${type}:${file!.data}`);
    }
    if (action === 'copy') {
      const metadata = JSON.parse(init.body as string);
      return json(this.meta(this.add(metadata.name, file!.mimeType, metadata.parents[0], { data: file!.data })));
    }
    if (method === 'POST') {
      const metadata = JSON.parse(init.body as string);
      return json(this.meta(this.add(metadata.name, metadata.mimeType, metadata.parents[0])));
    }
    if (method === 'PATCH') {
      Object.assign(file!, JSON.parse(init.body as string));
      const add = url.searchParams.get('addParents');
      if (add) file!.parents = [add];
      file!.version++;
      return json(this.meta(file!));
    }
    assert.equal(method, 'GET');
    if (file && url.searchParams.get('alt') === 'media') {
      const range = /^bytes=(\d+)-(\d*)$/.exec(headers.range ?? '');
      if (!range) return new Response(new Uint8Array(file.data));
      const start = Number(range[1]);
      if (start >= file.data.length) return fail(416, 'requestedRangeNotSatisfiable');
      return new Response(new Uint8Array(file.data.subarray(start, range[2] ? Number(range[2]) + 1 : undefined)), {
        status: 206,
      });
    }
    if (file) return json(this.meta(file));

    const q = url.searchParams.get('q')!;
    const parent = /^'([^']+)' in parents/.exec(q)![1]!;
    const names = [...q.matchAll(/name = '((?:\\.|[^'\\])*)'/g)].map((m) => m[1]!.replace(/\\(.)/g, '$1'));
    const found = [...this.files.values()].filter(
      (f) => f.parents.includes(parent) && !f.trashed && (names.length === 0 || names.includes(f.name)),
    );
    return json({ files: found.map((f) => this.meta(f)) });
  }) as unknown as typeof fetch;
}

function setup() {
  const drive = new FakeDrive();
  const open = () => new GoogleDriveAdapter({ root: { name: 'My Drive' }, accessToken: async () => 'token', fetch: drive.fetch });
  return { drive, open, fs: open() };
}

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array) => new TextDecoder().decode(data);

const code = (errno: string) => (error: unknown) => {
  assert.ok(isVfsError(error), String(error));
  assert.equal(error.code, errno, error.message);
  return true;
};

test('만들기, 읽기, 쓰기, 목록, stat 이 동작한다', async () => {
  const { fs } = setup();
  await fs.mkdir('/문서');
  await fs.create('/문서/a.md', bytes('hello'), true);
  assert.equal(text(await fs.read('/문서/a.md')), 'hello');
  assert.equal(text(await fs.read('/문서/a.md', 1, 3)), 'ell');
  assert.equal(text(await fs.read('/문서/a.md', 99)), '');
  const { stat, conflict } = await fs.write('/문서/a.md', bytes('bye'));
  assert.equal(conflict, undefined);
  assert.equal(stat.size, 3);
  assert.deepEqual((await fs.readdir('/문서')).map((s) => [s.name, s.kind]), [['a.md', 'file']]);
  assert.equal((await fs.stat('/')).name, '');
  assert.equal((await fs.stat('/문서')).kind, 'dir');
  await assert.rejects(fs.create('/문서/A.MD', undefined, true), code('EEXIST'));
  await assert.rejects(fs.mkdir('/문서'), code('EEXIST'));
  await assert.rejects(fs.read('/문서'), code('EISDIR'));
  await assert.rejects(fs.stat('/없음'), code('ENOENT'));
  await assert.rejects(fs.stat('/문서/a.md/x'), code('ENOTDIR'));
});

test('큰 파일은 resumable 로 만들고 덮어쓴다', async () => {
  const { drive, fs } = setup();
  const big = new Uint8Array(6 * 1024 * 1024).fill(97);
  await fs.create('/big.bin', big, true);
  await fs.write('/big.bin', big.subarray(1));
  assert.equal((await fs.stat('/big.bin')).size, big.length - 1);
  assert.equal(drive.calls.filter((c) => c.method === 'PUT').length, 2);
});

test('경로 해석: 캐시, 대소문자, NFD, 같은 이름, 바꿔 보여 주는 문자', async () => {
  const { drive, fs } = setup();
  const dir = drive.add('한글'.normalize('NFD'), FOLDER);
  drive.add('Readme.md', 'text/markdown', dir.id, { text: 'r' });
  drive.add('two.txt', 'text/plain', 'root', { text: '1' });
  drive.add('two.txt', 'text/plain', 'root', { text: '2' });
  drive.add('a/b', 'text/plain', 'root', { text: 'slash' });

  assert.equal(text(await fs.read('/한글/readme.md')), 'r');
  const lists = () => drive.calls.filter((c) => c.url.searchParams.has('q')).length;
  const before = lists();
  await fs.read('/한글/readme.md');
  assert.equal(lists(), before);

  await assert.rejects(fs.read('/two.txt'), code('EAMBIGUOUS'));
  assert.ok((await fs.readdir('/')).some((s) => s.name === 'a\u2215b'));
  assert.equal(text(await fs.read('/a\u2215b')), 'slash');
  await fs.mkdir('/to');
  await fs.rename('/a\u2215b', '/to/a\u2215b');
  assert.ok([...drive.files.values()].some((f) => f.name === 'a/b'));
});

test('`이름~id8` 로 같은 이름을 고른다', async () => {
  const { drive, fs } = setup();
  drive.add('x', 'text/plain', 'root', { id: 'aaaaaaaa1', text: '1' });
  drive.add('x', 'text/plain', 'root', { id: 'bbbbbbbb2', text: '2' });
  assert.equal(text(await fs.read('/x~bbbbbbbb')), '2');
});

test('네이티브 문서는 내보내 읽고 쓰면 EROFS 와 변환 안내가 나온다', async () => {
  const { drive, fs } = setup();
  drive.add('doc', DOC, 'root', { text: 'd' });
  drive.add('sheet', SHEET, 'root', { text: 's' });
  drive.add('deck', SLIDES, 'root', { text: 'p' });
  drive.add('form', 'application/vnd.google-apps.form');

  assert.equal(text(await fs.read('/doc')), 'text/markdown:d');
  assert.equal(text(await fs.read('/sheet')), 'text/csv:s');
  assert.equal(text(await fs.read('/deck')), 'text/plain:p');
  assert.equal((await fs.stat('/doc')).kind, 'native');
  await assert.rejects(fs.read('/form'), code('ENOTSUP'));
  for (const call of [() => fs.write('/doc', bytes('x')), () => fs.create('/doc', bytes('x'), false)]) {
    await assert.rejects(call(), (error: unknown) => {
      code('EROFS')(error);
      assert.match((error as { detail: string }).detail, /cfs export "doc" --format md or cfs export "doc" --format docx/);
      return true;
    });
  }
});

test('if_version 이 다르면 원본을 두고 복사본에 쓴다', async () => {
  const { drive, fs } = setup();
  const file = drive.add('보고서.md', 'text/markdown', 'root', { text: '원본' });
  const first = await fs.write('/보고서.md', bytes('새 판'), 'old');
  assert.deepEqual(first.conflict, { path: '/보고서.md', copyPath: '/보고서 (1).md' });
  assert.equal(file.data.toString(), '원본');
  assert.equal(text(await fs.read('/보고서 (1).md')), '새 판');
  const second = await fs.write('/보고서.md', bytes('또'), 'old');
  assert.equal(second.conflict?.copyPath, '/보고서 (2).md');
  assert.equal((await fs.write('/보고서.md', bytes('ok'), '1')).conflict, undefined);
});

test('rename 은 이동과 덮어쓰기를 하고 밀려난 대상은 휴지통으로 간다', async () => {
  const { drive, fs } = setup();
  await fs.mkdir('/a');
  await fs.mkdir('/b');
  await fs.create('/a/x', bytes('x'), true);
  await fs.create('/b/y', bytes('y'), true);
  await assert.rejects(fs.rename('/a/x', '/b/y'), code('EEXIST'));
  await assert.rejects(fs.rename('/a', '/a/inside'), code('EINVAL'));
  await fs.rename('/a/x', '/b/y', true);
  assert.equal(text(await fs.read('/b/y')), 'x');
  await assert.rejects(fs.stat('/a/x'), code('ENOENT'));
  assert.equal([...drive.files.values()].filter((f) => f.trashed).length, 1);
  await fs.rename('/b/y', '/b/Y');
  assert.deepEqual((await fs.readdir('/b')).map((s) => s.name), ['Y']);
});

test('unlink, rmdir 은 휴지통으로만 보낸다', async () => {
  const { drive, fs } = setup();
  await fs.mkdir('/d');
  await fs.create('/d/f', bytes('f'), true);
  await assert.rejects(fs.rmdir('/d'), code('ENOTEMPTY'));
  await assert.rejects(fs.unlink('/d'), code('EISDIR'));
  await assert.rejects(fs.rmdir('/d/f'), code('ENOTDIR'));
  await assert.rejects(fs.rmdir('/'), code('EPERM'));
  await fs.unlink('/d/f');
  await fs.rmdir('/d');
  assert.deepEqual(drive.live('root'), []);
  assert.equal([...drive.files.values()].filter((f) => f.trashed).length, 2);
  assert.ok(drive.calls.every((c) => c.method !== 'DELETE'));
});

test('copy 는 서버 쪽에서 복사한다', async () => {
  const { fs } = setup();
  await fs.create('/a', bytes('a'), true);
  await fs.copy('/a', '/b');
  assert.equal(text(await fs.read('/b')), 'a');
  await assert.rejects(fs.copy('/a', '/b'), code('EEXIST'));
});

test('바로가기는 링크이고 읽고 쓰기는 대상에 한다', async () => {
  const { drive, open } = setup();
  const dir = drive.add('real', FOLDER);
  const file = drive.add('f.md', 'text/markdown', dir.id, { text: 'v1', version: 7 });
  drive.add('link.md', SHORTCUT, 'root', { target: file.id });
  drive.add('linkdir', SHORTCUT, 'root', { target: dir.id });
  const fs = open();

  assert.equal((await fs.stat('/link.md')).kind, 'symlink');
  assert.equal(text(await fs.read('/linkdir/f.md')), 'v1');
  // 바로가기로 읽고 바로 쓰면 충돌이 아니다.
  const shell = new ShellFs(staticMounts({ G: open() }));
  await shell.read(resolvePath('G:/link.md'));
  assert.equal((await shell.write(resolvePath('G:/link.md'), bytes('v2'))).conflict, undefined);
  assert.equal(file.data.toString(), 'v2');
  await fs.unlink('/link.md');
  assert.equal(file.trashed, false);
});

test('API 에러는 errno 가 되고 읽기 전용 파일은 EACCES 다', async () => {
  const { drive } = setup();
  drive.add('locked', 'text/plain', 'root', { canEdit: false });
  const respond = (status: number, reason: string) =>
    new GoogleDriveAdapter({
      root: { name: 'd', driveId: 'D1' },
      accessToken: async () => 'token',
      fetch: (async () =>
        new Response(JSON.stringify({ error: { message: reason, errors: [{ reason }] } }), { status })) as typeof fetch,
    }).stat('/a');
  await assert.rejects(respond(403, 'insufficientFilePermissions'), code('EACCES'));
  await assert.rejects(respond(403, 'userRateLimitExceeded'), code('ENOTSUP'));
  await assert.rejects(respond(403, 'storageQuotaExceeded'), code('EQUOTA'));
  await assert.rejects(respond(404, 'notFound'), code('ENOENT'));
  await assert.rejects(respond(500, 'backendError'), code('EIO'));
  await assert.rejects(setup().fs.stat('/a'), code('ENOENT'));
  const fs = new GoogleDriveAdapter({ root: { name: 'd' }, accessToken: async () => 'token', fetch: drive.fetch });
  await assert.rejects(fs.write('/locked', bytes('x')), code('EACCES'));
});

test('모든 호출에 supportsAllDrives 가 붙고 공유 드라이브는 driveId 로 묻는다', async () => {
  const { drive } = setup();
  drive.add('', FOLDER, undefined, { id: 'D1' });
  const fs = new GoogleDriveAdapter({ root: { name: 'd', driveId: 'D1' }, accessToken: async () => 'token', fetch: drive.fetch });
  await fs.mkdir('/d');
  await fs.create('/d/a', bytes('a'), true);
  await fs.create('/d/big', new Uint8Array(6 * 1024 * 1024), true);
  await fs.copy('/d/a', '/d/b');
  await fs.write('/d/a', bytes('b'));
  await fs.read('/d/a');
  await fs.rename('/d/b', '/c');
  await fs.unlink('/c');
  drive.add('doc', DOC, 'D1');
  await fs.read('/doc');

  for (const { url } of drive.calls) assert.equal(url.searchParams.get('supportsAllDrives'), 'true', url.href);
  const lists = drive.calls.filter((c) => c.url.searchParams.has('q'));
  assert.equal(lists[0]!.url.searchParams.get('driveId'), 'D1');
});

test('어댑터 코드에 영구 삭제와 권한 호출이 없다', async () => {
  const dir = new URL('../src/adapters/gdrive/', import.meta.url);
  for (const name of await readdir(dir)) {
    const source = await readFile(new URL(name, dir), 'utf8');
    assert.doesNotMatch(source, /DELETE|emptyTrash|\/trash\b|\/permissions/, name);
  }
});
