import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { strToU8, zipSync } from 'fflate';

import { FolderCache, GoogleDriveAdapter } from '../src/adapters/gdrive/index.js';
import { staticMounts, ShellFs } from '../src/shell/fs.js';
import { isVfsError } from '../src/vfs/errors.js';
import { resolvePath } from '../src/vfs/path.js';

process.env.TOKEN_SECRET ??= 'test-secret-test-secret-test-secret';
process.env.GOOGLE_CLIENT_ID ??= 'cid.example';
process.env.GOOGLE_CLIENT_SECRET ??= 'gsecret';
process.env.PUBLIC_BASE_URL ??= 'https://cfs.example';
const { mountRoutes } = await import('../src/server/mount-routes.js');
const { createServices } = await import('../src/server/services.js');
const { MemoryBlobStore } = await import('../src/store/memory.js');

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
  modifiedTime?: string;
}

/** 어댑터가 부르는 만큼만 흉내 내는 Drive API. */
class FakeDrive {
  files = new Map<string, File>();
  calls: { method: string; url: URL }[] = [];
  quota: { usage: string; limit?: string } = { usage: '10', limit: '100' };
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

  /** 지운 폴더 안의 항목도 trashed 다. */
  private inTrash(f: File): boolean {
    const parent = this.files.get(f.parents[0] ?? '');
    return f.trashed || (parent !== undefined && this.inTrash(parent));
  }

  private meta(f: File) {
    const native = f.mimeType.startsWith('application/vnd.google-apps.');
    return {
      id: f.id,
      name: f.name,
      mimeType: f.mimeType,
      parents: f.parents,
      version: String(f.version),
      trashed: this.inTrash(f),
      explicitlyTrashed: f.trashed,
      webViewLink: `https://drive.example/${f.id}`,
      createdTime: '2026-01-01T00:00:00.000Z',
      modifiedTime: f.modifiedTime ?? '2026-01-02T00:00:00.000Z',
      capabilities: { canEdit: f.canEdit },
      ...(native ? {} : { size: String(f.data.length), md5Checksum: createHash('md5').update(f.data).digest('hex') }),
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
    if (url.pathname === '/drive/v3/about') return json({ storageQuota: this.quota });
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
    if (!q.includes(' in parents')) {
      const text = /fullText contains '((?:\\.|[^'\\])*)'/.exec(q)?.[1]!.replace(/\\(.)/g, '$1');
      const found = [...new Set(this.files.values())].filter((f) =>
        text === undefined ? this.inTrash(f) : !this.inTrash(f) && `${f.name}\n${f.data}`.includes(text),
      );
      // 한 쪽에 하나씩 주어 쪽 넘김까지 시험한다.
      const at = Number(url.searchParams.get('pageToken') ?? 0);
      return json({
        files: found.slice(at, at + 1).map((f) => this.meta(f)),
        ...(at + 1 < found.length ? { nextPageToken: String(at + 1) } : {}),
      });
    }
    const parent = this.files.get(/^'([^']+)' in parents/.exec(q)![1]!)?.id ?? '';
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
  assert.equal((await fs.write('/보고서.md', bytes('ok'), (await fs.stat('/보고서.md')).version)).conflict, undefined);
});

test('판 값은 내용 해시라서 version 만 올라가면 충돌이 아니고 내용이 바뀌면 복사본이 생긴다', async () => {
  const { drive, fs } = setup();
  const file = drive.add('a.md', 'text/markdown', 'root', { text: '1' });
  drive.add('link.md', SHORTCUT, 'root', { target: file.id });
  const { stat } = await fs.write('/a.md', bytes('2'));
  assert.equal(stat.version, createHash('md5').update('2').digest('hex'));

  // 드라이브는 업로드 뒤 내용이 그대로여도 version 을 다시 올린다.
  file.version++;
  assert.equal((await fs.stat('/a.md')).version, stat.version);
  assert.equal((await fs.stat('/link.md')).version, stat.version);
  const again = await fs.write('/a.md', bytes('3'), stat.version);
  assert.equal(again.conflict, undefined);
  assert.deepEqual(drive.live('root'), ['a.md', 'link.md']);

  file.data = Buffer.from('다른 사람');
  file.version++;
  const late = await fs.write('/a.md', bytes('4'), again.stat.version);
  assert.deepEqual(late.conflict, { path: '/a.md', copyPath: '/a (1).md' });
  assert.equal(file.data.toString(), '다른 사람');

  // 해시가 없는 폴더와 네이티브 문서는 수정 시각이다.
  drive.add('doc', DOC, 'root', { modifiedTime: '2026-02-03T00:00:00.000Z' });
  assert.equal((await fs.stat('/doc')).version, '2026-02-03T00:00:00.000Z');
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

/** 실제 드라이브처럼 `root` 는 별칭이고 부모 id 에는 진짜 id 가 나온다. */
function aliased() {
  const { drive, open } = setup();
  const root = drive.files.get('root')!;
  root.id = '0AROOT';
  drive.files.set(root.id, root);
  return { drive, open, fs: open(), root: root.id };
}

test('search 는 하위 폴더까지 경로와 함께 찾고 마운트 밖은 버린다', async () => {
  const { drive, fs, root } = aliased();
  const a = drive.add('a', FOLDER, root);
  const b = drive.add('b', FOLDER, a.id);
  drive.add("it's.md", 'text/markdown', b.id, { text: "예산 it's" });
  drive.add('예산.txt', 'text/plain', root);
  drive.add('예산-밖.txt', 'text/plain', 'elsewhere');
  drive.add('예산-지움.txt', 'text/plain', a.id, { trashed: true });
  drive.add('link', SHORTCUT, root, { target: a.id });

  const paths = async (at: string, q: string) => (await fs.search(at, q)).map((h) => h.path).sort();
  assert.deepEqual(await paths('/', '예산'), ["/a/b/it's.md", '/예산.txt']);
  assert.deepEqual(await paths('/a', '예산'), ["/a/b/it's.md"]);
  assert.deepEqual(await paths('/link', '예산'), ["/link/b/it's.md"]);
  assert.deepEqual(await paths('/', "it's"), ["/a/b/it's.md"]);
  assert.deepEqual(await paths('/', '없는말'), []);
  assert.equal(text(await fs.read((await fs.search('/a', '예산'))[0]!.path)), "예산 it's");
  await assert.rejects(fs.search('/', ' '), code('EINVAL'));
  await assert.rejects(fs.search('/예산.txt', 'x'), code('ENOTDIR'));
  await assert.rejects(fs.search('/없음', 'x'), code('ENOENT'));
});

test('공유 드라이브의 검색과 휴지통은 그 드라이브만 묻는다', async () => {
  const { drive } = setup();
  drive.add('', FOLDER, undefined, { id: 'D1' });
  drive.add('hit', 'text/plain', 'D1');
  const fs = new GoogleDriveAdapter({ root: { name: 'd', driveId: 'D1' }, accessToken: async () => 'token', fetch: drive.fetch });
  assert.deepEqual((await fs.search('/', 'hit')).map((h) => h.path), ['/hit']);
  await fs.unlink('/hit');
  assert.equal((await fs.trash_list()).length, 1);
  for (const { url } of drive.calls.filter((c) => c.url.searchParams.has('q'))) {
    assert.equal(url.searchParams.get('driveId'), 'D1');
    assert.equal(url.searchParams.get('corpora'), 'drive');
  }
  await assert.rejects(fs.quota(), code('ENOTSUP'));
});

test('export 는 문서 종류마다 정해진 형식만 받는다', async () => {
  const { drive, fs } = setup();
  drive.add('doc', DOC, 'root', { text: 'd' });
  drive.add('sheet', SHEET, 'root', { text: 's' });
  drive.add('deck', SLIDES, 'root', { text: 'p' });
  drive.add('form', 'application/vnd.google-apps.form');
  drive.add('plain.md', 'text/markdown');
  assert.equal(text(await fs.export('/doc', 'md')), 'text/markdown:d');
  assert.match(text(await fs.export('/doc', '.DOCX')), /wordprocessingml\.document:d$/);
  assert.equal(text(await fs.export('/sheet', 'csv')), 'text/csv:s');
  assert.equal(text(await fs.export('/deck', 'pdf')), 'application/pdf:p');
  await assert.rejects(fs.export('/sheet', 'docx'), (error: unknown) => {
    code('EINVAL')(error);
    assert.match((error as Error).message, /use one of: csv, pdf/);
    return true;
  });
  await assert.rejects(fs.export('/doc', 'constructor'), code('EINVAL'));
  await assert.rejects(fs.export('/form', 'pdf'), code('EINVAL'));
  await assert.rejects(fs.export('/plain.md', 'pdf'), code('EINVAL'));
});

test('10MB 를 넘는 내보내기는 권한 문제로 보이지 않는다', async () => {
  const { drive } = setup();
  drive.add('doc', DOC);
  const limited = (async (input: string, init?: RequestInit) =>
    input.includes('/export')
      ? new Response(JSON.stringify({ error: { message: 'too large', errors: [{ reason: 'exportSizeLimitExceeded' }] } }), { status: 403 })
      : drive.fetch(input, init)) as typeof fetch;
  const fs = new GoogleDriveAdapter({ root: { name: 'd' }, accessToken: async () => 'token', fetch: limited });
  await assert.rejects(fs.export('/doc', 'pdf'), code('ENOTSUP'));
});

test('quota 는 한도가 없으면 total 을 비운다', async () => {
  const { drive, fs } = setup();
  assert.deepEqual(await fs.quota(), { used: 10, total: 100 });
  drive.quota = { usage: '7' };
  assert.deepEqual(await fs.quota(), { used: 7 });
});

test('trash_list 는 직접 지운 것만 보이고 restore 는 제자리로 되돌린다', async () => {
  const { drive, fs, root } = aliased();
  const dir = drive.add('d', FOLDER, root);
  const file = drive.add('f.md', 'text/markdown', dir.id, { text: 'f' });
  const outside = drive.add('밖', 'text/plain', 'elsewhere', { trashed: true });

  await fs.unlink('/d/f.md');
  assert.deepEqual(await fs.trash_list(), [{ id: file.id, name: 'f.md', originalPath: '/d/f.md' }]);
  await assert.rejects(fs.stat('/d/f.md'), code('ENOENT'));
  assert.equal((await fs.restore(file.id)).name, 'f.md');
  assert.equal(text(await fs.read('/d/f.md')), 'f');
  assert.deepEqual(await fs.trash_list(), []);

  // 폴더를 지우면 폴더만 보이고, 안의 것은 폴더부터 되돌려야 한다.
  await fs.unlink('/d/f.md');
  await fs.rmdir('/d');
  await assert.rejects(fs.restore(file.id), code('ENOENT'));
  await fs.restore(dir.id);
  await fs.create('/d/F.md', bytes('새것'), true);
  await assert.rejects(fs.restore(file.id), code('EEXIST'));
  assert.equal(file.trashed, true);

  await assert.rejects(fs.restore(dir.id), code('ENOENT'));
  await assert.rejects(fs.restore(outside.id), code('ENOENT'));
  await assert.rejects(fs.restore('nope'), code('ENOENT'));
  assert.equal(outside.trashed, true);
});

/** 글자 하나 이상을 그리는 가장 작은 PDF. */
function tinyPdf(words: string): string {
  const stream = `BT /F1 12 Tf 10 100 Td (${words}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 6\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  return `${out}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
}

test('text 는 PDF, docx, xlsx, pptx, hwpx 의 텍스트를 뽑는다', async () => {
  const { drive, fs } = setup();
  const zip = (files: Record<string, string>) =>
    Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, xml]) => [name, strToU8(xml)]))));
  const add = (name: string, data: Buffer) => drive.add(name, 'application/octet-stream', 'root', { data });
  add('a.pdf', Buffer.from(tinyPdf('Hello PDF'), 'latin1'));
  add('a.docx', zip({ 'word/document.xml': '<w:p><w:r><w:t>워드</w:t></w:r></w:p>' }));
  add('a.xlsx', zip({
    'xl/workbook.xml': '<workbook><sheets><sheet name="표" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1" t="inlineStr"><is><t>둘</t></is></c></row></sheetData>',
  }));
  add('a.pptx', zip({ 'ppt/slides/slide1.xml': '<a:p><a:r><a:t>발표</a:t></a:r></a:p>' }));
  add('a.hwpx', zip({ 'Contents/section0.xml': '<hp:p><hp:run><hp:t>한글</hp:t></hp:run></hp:p>' }));
  add('broken.docx', Buffer.from('not a zip'));
  add('a.bin', Buffer.from('x'));
  drive.add('doc', DOC, 'root', { text: 'd' });

  const expected = { pdf: /Hello PDF/, docx: /^워드$/, xlsx: /## 표\n1,둘/, pptx: /발표/, hwpx: /^한글$/ };
  for (const [type, pattern] of Object.entries(expected)) assert.match((await fs.text(`/a.${type}`)).text, pattern, type);
  assert.equal((await fs.text('/doc')).text, 'text/markdown:d');
  await assert.rejects(fs.text('/broken.docx'), code('EIO'));
  await assert.rejects(fs.text('/a.bin'), code('EINVAL'));
});

test('url 은 웹 링크를 주고 바로가기는 대상의 링크를 준다', async () => {
  const { drive, fs, root } = aliased();
  const file = drive.add('f', 'text/plain', root);
  drive.add('link', SHORTCUT, root, { target: file.id });
  assert.equal(await fs.url('/f'), `https://drive.example/${file.id}`);
  assert.equal(await fs.url('/link'), `https://drive.example/${file.id}`);
  assert.equal(await fs.url('/'), 'https://drive.example/0AROOT');
  await assert.rejects(fs.url('/없음'), code('ENOENT'));
});

test('upload_url 의 주소로 새 파일을 만들고 있는 파일을 바꾼다', async () => {
  const { drive, fs } = setup();
  const put = async (url: string, body: string) =>
    drive.fetch(url, { method: 'PUT', body: bytes(body), headers: { authorization: 'Bearer token' } });
  const made = await fs.upload_url('/새.pdf', 3);
  assert.equal(made.method, 'PUT');
  assert.equal(made.contentType, 'application/pdf');
  assert.deepEqual(drive.live('root'), []);
  await put(made.url, 'one');
  assert.equal(text(await fs.read('/새.pdf')), 'one');
  await put((await fs.upload_url('/새.pdf')).url, 'two');
  assert.equal(text(await fs.read('/새.pdf')), 'two');
  assert.deepEqual(drive.live('root'), ['새.pdf']);

  drive.add('doc', DOC);
  drive.add('dir', FOLDER);
  await assert.rejects(fs.upload_url('/doc'), code('EROFS'));
  await assert.rejects(fs.upload_url('/dir'), code('EISDIR'));
  await assert.rejects(fs.upload_url('/x', -1), code('EINVAL'));
});

test('어댑터 코드에 영구 삭제와 권한 호출이 없다', async () => {
  const dir = new URL('../src/adapters/gdrive/', import.meta.url);
  for (const name of await readdir(dir)) {
    const source = await readFile(new URL(name, dir), 'utf8');
    assert.doesNotMatch(source, /DELETE|emptyTrash|\/trash\b|\/permissions/, name);
  }
});

test('utimens 는 modifiedTime 만 바꾼다', async () => {
  const drive = new FakeDrive();
  const file = drive.add('a.txt', 'text/plain', 'root', { text: 'a' });
  const fs = new GoogleDriveAdapter({ root: { name: 'My Drive' }, accessToken: async () => 'token', fetch: drive.fetch });
  await fs.utimens('/a.txt', '2020-01-01T00:00:00Z');
  assert.equal((await fs.stat('/a.txt')).mtime, '2020-01-01T00:00:00.000Z');
  assert.equal(file.data.toString(), 'a');
});

test('동의로 만든 마운트의 driveId, folderId 가 어댑터의 루트가 되어 마운트 표로 읽힌다', async (t) => {
  const { drive } = aliased();
  const email = 'user@example.com';
  drive.add('mine.txt', 'text/plain', '0AROOT', { text: 'mine' });
  drive.add('', FOLDER, undefined, { id: 'D1' });
  drive.add('outside.txt', 'text/plain', 'D1', { text: 'outside' });
  const dir = drive.add('프로젝트', FOLDER, 'D1');
  drive.add('a.txt', 'text/plain', dir.id, { text: 'inside' });
  drive.add('_비공개', FOLDER, dir.id);

  const json = (body: unknown) => new Response(JSON.stringify(body));
  t.mock.method(globalThis, 'fetch', (async (input: string, init?: RequestInit) => {
    const { origin, pathname } = new URL(input);
    if (origin === 'https://oauth2.googleapis.com') {
      const claims = Buffer.from(JSON.stringify({ email, email_verified: true })).toString('base64url');
      return json({
        access_token: 'token',
        refresh_token: 'rt',
        expires_in: 3600,
        scope: 'openid email https://www.googleapis.com/auth/drive',
        id_token: `h.${claims}.s`,
      });
    }
    if (pathname === '/drive/v3/drives') return json({ drives: [{ id: 'D1', name: '팀' }] });
    return drive.fetch(input, init);
  }) as typeof fetch);

  const services = createServices(new MemoryBlobStore());
  const user = { sub: '1', email };
  const mount = async (request: object) => {
    const { loginUrl } = await services.mounts.request(user, { service: 'gdrive', ...request });
    const query = new URLSearchParams({ code: 'c', state: new URL(loginUrl).searchParams.get('state')! });
    const res = await mountRoutes(services.mounts).request(`/gdrive/callback?${query}`);
    assert.equal(res.status, 200, await res.text());
  };
  await mount({ drive: 'G' });
  await mount({ drive: 'T', root: { drive: '팀' } });
  await mount({ drive: 'P', root: { drive: '팀', folder: '/프로젝트' }, mode: 'ro' });
  await mount({ drive: 'Q', root: { drive: '팀', folder: '/프로젝트' }, hidePrivate: false });

  const table = services.mountTable(user);
  const roots = Object.fromEntries((await table.entries()).map((e) => [e.drive, e.root]));
  assert.deepEqual(roots.G, { folderId: '0AROOT', name: 'My Drive' });
  assert.deepEqual(roots.T, { driveId: 'D1', folderId: 'D1', name: '팀' });
  assert.deepEqual(roots.P, { driveId: 'D1', folderId: dir.id, name: '팀/프로젝트' });

  const shell = new ShellFs(table);
  const names = async (path: string) => (await shell.readdir(resolvePath(path))).map((s) => s.name).sort();
  drive.calls = [];
  assert.equal(text(await shell.read(resolvePath('P:/a.txt'))), 'inside');
  const lists = drive.calls.filter((c) => c.url.searchParams.has('q'));
  assert.ok(lists.length > 0);
  for (const { url } of lists) {
    assert.equal(url.searchParams.get('driveId'), 'D1');
    assert.ok(url.searchParams.get('q')!.startsWith(`'${dir.id}' in parents`));
  }
  assert.equal(text(await shell.read(resolvePath('G:/mine.txt'))), 'mine');
  assert.equal(text(await shell.read(resolvePath('T:/프로젝트/a.txt'))), 'inside');
  await assert.rejects(shell.read(resolvePath('P:/outside.txt')), code('ENOENT'));

  assert.deepEqual(await names('G:/'), ['mine.txt']);
  assert.deepEqual(await names('T:/'), ['outside.txt', '프로젝트']);
  assert.deepEqual(await names('P:/'), ['a.txt']);
  assert.deepEqual(await names('Q:/'), ['_비공개', 'a.txt']);
  await assert.rejects(shell.write(resolvePath('P:/a.txt'), bytes('x')), code('EROFS'));
});

test('재귀 탐색은 폴더마다 목록 요청 하나만 쓴다', async () => {
  const { drive, fs } = setup();
  const a = drive.add('a', FOLDER);
  for (const name of ['b', 'c']) drive.add('f.txt', 'text/plain', drive.add(name, FOLDER, a.id).id, { text: '1' });
  await fs.readdir('/a');
  const before = drive.calls.length;
  await fs.readdir('/a/b');
  await fs.readdir('/a/c');
  assert.equal(drive.calls.length - before, 2);
});

test('폴더 위치는 요청 사이에 ttl 동안 기억하고 계정마다 나눈다', async () => {
  const drive = new FakeDrive();
  const a = drive.add('a', FOLDER);
  const b = drive.add('b', FOLDER, a.id);
  drive.add('f.md', 'text/markdown', b.id, { text: 'x' });
  let now = 0;
  const cache = new FolderCache(60_000, 100, () => now);
  const open = (scope: string) =>
    new GoogleDriveAdapter({ root: { name: 'My Drive' }, accessToken: async () => 'token', fetch: drive.fetch, folders: { cache, scope } });
  const lists = () => drive.calls.filter((c) => c.url.searchParams.has('q')).length;

  assert.equal(text(await open('gdrive:u1').read('/a/b/f.md')), 'x');
  const first = lists();
  // 새 요청(새 인스턴스)도 a, b 는 다시 묻지 않고 파일 이름만 묻는다.
  assert.equal(text(await open('gdrive:u1').read('/a/b/f.md')), 'x');
  assert.equal(lists() - first, 1);
  // 다른 계정은 따로 찾는다.
  const second = lists();
  await open('gdrive:u2').read('/a/b/f.md');
  assert.equal(lists() - second, 3);
  // ttl 이 지나면 다시 찾는다.
  now = 61_000;
  const third = lists();
  await open('gdrive:u1').read('/a/b/f.md');
  assert.equal(lists() - third, 3);
});

test('이 인스턴스에서 옮긴 폴더는 요청 사이 캐시에서도 지운다', async () => {
  const drive = new FakeDrive();
  drive.add('a', FOLDER);
  const cache = new FolderCache();
  const open = () =>
    new GoogleDriveAdapter({ root: { name: 'My Drive' }, accessToken: async () => 'token', fetch: drive.fetch, folders: { cache, scope: 's' } });
  await open().stat('/a');
  await open().rename('/a', '/b');
  await assert.rejects(open().stat('/a'), code('ENOENT'));
  assert.equal((await open().stat('/b')).kind, 'dir');
});
