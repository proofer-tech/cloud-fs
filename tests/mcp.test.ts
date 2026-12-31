// MCP 요청(HTTP, Bearer, Mcp-Session-Id)부터 가짜 어댑터까지.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';

process.env.TOKEN_SECRET = 'test-secret-test-secret-test-secret';
process.env.PUBLIC_BASE_URL = 'https://cfs.example';
process.env.ALLOWED_EMAILS = 'me@proofer.tech';

const { handleMcp } = await import('../src/mcp/handler.js');
const { INTRO } = await import('../src/mcp/intro.js');
const { buildServer } = await import('../src/mcp/server.js');
const { createServices } = await import('../src/server/services.js');
const { seal, nowSec } = await import('../src/server/crypto.js');
const { MemoryBlobStore } = await import('../src/store/memory.js');
const { MemoryAdapter } = await import('../src/adapters/memory/index.js');
const { readSessionId } = await import('../src/mcp/session.js');

const user = { sub: '1', email: 'me@proofer.tech' };
const URL_ = 'https://cfs.example/mcp';

const text = (data: Uint8Array) => new TextDecoder().decode(data);

async function setup(context?: string) {
  const drives = new Map<string, InstanceType<typeof MemoryAdapter>>();
  const drive = (name: string) => {
    if (!drives.has(name)) drives.set(name, new MemoryAdapter());
    return drives.get(name)!;
  };
  const provider = {
    service: 'gdrive' as const,
    defaultDrive: 'G',
    authorizeUrl: () => 'https://consent.example/',
    exchange: async () => ({ email: user.email, refreshToken: 'rt' }),
    refresh: async () => ({ accessToken: 'at', expiresIn: 3600 }),
    resolveRoot: async () => ({ folderId: 'r', name: 'r' }),
    canAccess: async () => true,
  };
  const services = createServices(new MemoryBlobStore(), {
    providers: { gdrive: provider },
    adapters: { gdrive: ({ root }) => drive(root.name) },
  });
  const mount = (team?: string) =>
    services.mounts.complete(
      { kind: 'mount', ...user, service: 'gdrive', team, drive: 'G', root: {}, mode: 'rw', hidePrivate: true, isDefault: true, exp: nowSec() + 60 },
      { email: user.email, refreshToken: 'rt' },
    );
  // 개인 G: 와 팀 G: 를 둔다.
  await mount();
  await services.teamAdmin.create(user, 'proofer');
  await mount('proofer');

  const app = new Hono().all('/mcp', (c) => handleMcp(c, (ctx) => buildServer(ctx, services)));
  const token = seal('at', { sub: user.sub, em: user.email, aud: URL_, exp: nowSec() + 600 });
  let session: string | undefined;
  let id = 0;
  const send = async (method: string, params: unknown) =>
    app.request(URL_, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(session ? { 'mcp-session-id': session } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
  const rpc = async (method: string, params: unknown) => {
    const res = await send(method, params);
    assert.equal(res.status, 200, await res.clone().text());
    session ??= res.headers.get('mcp-session-id') ?? undefined;
    // 도구 호출은 SSE, 나머지는 JSON 으로 온다.
    const body = await res.text();
    const data = res.headers.get('content-type')?.startsWith('text/event-stream') ? /^data: (\{.*)$/m.exec(body)![1]! : body;
    return (JSON.parse(data) as any).result;
  };
  const store = drive('r');
  if (context !== undefined) store.seed('/CONTEXT.md', { data: context });
  const initialize = () => rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  const hello = await initialize();
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await rpc('tools/call', { name, arguments: args });
    assert.ok(result.structuredContent?.workspace, `${name}: ${JSON.stringify(result)}`);
    return { ...result.structuredContent, isError: result.isError === true };
  };
  const sh = (command: string, extra: Record<string, unknown> = {}) => call('exec', { command, shell: 'posix', ...extra });

  store.seed('/docs/a.md', { data: 'alpha\n' });
  store.seed('/_private/secret.md', { data: 'alpha secret\n' });
  store.seed('/_context-protocol/SCHEMA.md', { data: 'alpha schema\n' });
  store.seed('/docs/_index.md', { data: 'index\n' });
  const sid = () => readSessionId(session!, user.sub)!;
  return { send, rpc, call, sh, store, services, hello, initialize, sid };
}

test('exec: stdout, stderr, exit_code, cwd 를 돌려주고 세션이 위치를 기억한다', async () => {
  const s = await setup();
  const moved = await s.sh('cd /g/docs; cat a.md');
  assert.deepEqual(
    { stdout: moved.stdout, stderr: moved.stderr, exit_code: moved.exit_code, cwd: moved.cwd, workspace: moved.workspace },
    { stdout: 'alpha\n', stderr: '', exit_code: 0, cwd: 'G:/docs', workspace: 'me' },
  );
  assert.equal((await s.sh('pwd')).stdout, 'G:/docs\n');
  assert.equal((await s.sh('pwd', { cwd: 'G:/' })).cwd, 'G:/');
  assert.equal((await s.sh('pwd', { cwd: 'G:/nope' })).errno, 'ENOENT');
  assert.equal((await s.sh('cat', { stdin: 'in' })).stdout, 'in');
  const auto = await s.call('exec', { command: 'Get-Location' });
  assert.match(auto.stderr, /shell auto: powershell/);
  assert.equal((await s.sh('cat nope')).exit_code, 1);
  // 동시에 불러도 큐를 타서 위치 변경이 모두 반영된다.
  await s.sh('cd /g');
  await Promise.all([s.sh('cd docs'), s.sh('pushd /g/docs')]);
  assert.equal((await s.sh('pwd')).stdout, 'G:/docs\n');
});

test('exec: 읽기만 하는 줄은 앞 호출이 끝나지 않아도 돌고 위치를 저장하지 않는다', async () => {
  const s = await setup();
  await s.sh('cd /g/docs');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  // 다른 호출이 차례를 쥐고 있는 동안
  const held = s.services.sessions.exclusive(user.sub, s.sid(), async () => {
    await gate;
    return { result: 0 };
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const read = await s.sh('cat a.md | head -1');
  assert.equal(read.stdout, 'alpha\n');
  assert.equal(read.cwd, 'G:/docs');
  release();
  await held;
  // 쓰기 줄은 여전히 차례를 지켜 위치를 남긴다.
  await s.sh('cd /g');
  assert.equal((await s.sh('pwd')).stdout, 'G:/\n');
});

test('fs_*: 기본 연산마다 도구가 있고 fs_write 는 if_version 을 받는다', async () => {
  const s = await setup();
  const names = (await s.rpc('tools/list', {})).tools.map((t: { name: string }) => t.name);
  for (const op of 'stat readdir read write create mkdir rename unlink rmdir copy symlink readlink utimens search export trash_list restore versions changes quota ontology'.split(' ')) {
    assert.ok(names.includes(`fs_${op}`), op);
  }
  const read = await s.call('fs_read', { path: 'G:/docs/a.md' });
  assert.equal(read.content, 'alpha\n');
  const written = await s.call('fs_write', { path: 'G:/docs/a.md', content: 'one', if_version: read.version });
  assert.equal(written.result.path, 'G:/docs/a.md');
  const stale = await s.call('fs_write', { path: 'G:/docs/a.md', content: 'dHdv', encoding: 'base64', if_version: read.version });
  assert.equal(stale.result.path, 'G:/docs/a (1).md');
  assert.match(stale.warnings, /conflict/);
  assert.equal((await s.call('fs_read', { path: 'G:/docs/a (1).md', offset: 1, length: 2 })).content, 'wo');

  await s.call('fs_mkdir', { path: 'G:/n' });
  await s.call('fs_create', { path: 'G:/n/-c.txt', content: '', exclusive: true });
  assert.equal((await s.call('fs_create', { path: 'G:/n/-c.txt', exclusive: true })).errno, 'EEXIST');
  await s.call('fs_copy', { from: 'G:/n/-c.txt', to: 'G:/n/d.txt' });
  await s.call('fs_rename', { from: 'G:/n/d.txt', to: 'G:/n/e.txt' });
  await s.call('fs_utimens', { path: 'G:/n/e.txt', mtime: '2020-01-01T00:00:00Z' });
  await s.call('fs_symlink', { target: 'G:/n/e.txt', path: 'G:/n/l' });
  assert.equal((await s.call('fs_readlink', { path: 'G:/n/l' })).result.target, 'G:/n/e.txt');
  assert.equal((await s.call('fs_readdir', { path: 'G:/n' })).result.length, 3);
  await s.call('fs_unlink', { path: 'G:/n/l' });
  await s.call('fs_unlink', { path: 'G:/n/e.txt' });
  await s.call('fs_unlink', { path: 'G:/n/-c.txt' });
  await s.call('fs_rmdir', { path: 'G:/n' });
  assert.equal((await s.call('fs_restore', { item: 'G:/n' })).isError, false);
  assert.ok((await s.call('fs_trash_list', {})).result.length >= 3);
  assert.equal((await s.call('fs_stat', { path: 'G:/n' })).result.kind, 'dir');
  assert.ok((await s.call('fs_versions', { path: 'G:/docs/a.md' })).result.length > 1);
  assert.ok((await s.call('fs_quota', { drive: 'G:' })).result.used > 0);
  assert.ok((await s.call('fs_changes', { drive: 'G:' })).result.cursor);
  assert.equal((await s.call('fs_search', { text: 'zzz' })).isError, false);
  s.store.seed('/docs/gdoc', { kind: 'native', data: '# t\n' });
  assert.equal((await s.call('fs_export', { path: 'G:/docs/gdoc', format: 'md' })).content, '# t\n');
});

test('워크스페이스: 입력은 그 호출에만 쓰고 cfs ws use 는 이어진다', async () => {
  const s = await setup();
  await s.sh('cd /g/docs');
  const other = await s.sh('pwd', { workspace: 'proofer' });
  assert.deepEqual([other.workspace, other.stdout], ['proofer', '/\n']);
  assert.deepEqual(await s.sh('pwd').then((r) => [r.workspace, r.stdout]), ['me', 'G:/docs\n']);
  assert.equal((await s.sh('cfs ws use proofer')).workspace, 'proofer');
  assert.equal((await s.sh('pwd')).workspace, 'proofer');
  assert.equal((await s.call('fs_stat', { path: 'G:/' })).workspace, 'proofer');
  const refused = await s.sh('pwd', { workspace: 'nope' });
  assert.deepEqual([refused.isError, refused.errno, refused.workspace], [true, 'EACCES', 'nope']);
});

test('hide_private: `_` 폴더는 목록, 찾기, 검색, 트리에서 빠진다', async () => {
  const s = await setup();
  for (const command of ['ls -a /g', 'ls -R /g', 'find /g', 'tree /g', 'grep -r alpha /g', 'cfs search alpha', 'du -a /g', 'echo /g/_*']) {
    const out = (await s.sh(command)).stdout;
    assert.doesNotMatch(out, /_private|secret|_context|schema/i, command);
  }
  assert.match((await s.sh('ls /g/docs')).stdout, /_index\.md/);
  assert.doesNotMatch(JSON.stringify((await s.call('fs_readdir', { path: 'G:/' })).result), /_private|_context/);
  assert.doesNotMatch(JSON.stringify((await s.call('fs_search', { text: 'alpha' })).result), /_private|_context/);
  assert.doesNotMatch(JSON.stringify((await s.call('fs_changes', { drive: 'G:', cursor: '0' })).result), /_context/);
  // 보려면 옵션을 끈다.
  await s.sh('mount -o remount,show_private G:');
  assert.match((await s.sh('ls /g')).stdout, /_context-protocol\n_private/);
});

test('hide_private: 숨긴 폴더만 남아 못 지우면 이유를 알리고 숨긴 폴더는 그대로 둔다', async () => {
  const s = await setup();
  const reason = /only hidden folders .*mount -o remount,show_private G:/;
  const cases: [string, string, string][] = [
    ['posix', 'rmdir /g/t0/in', 't0'],
    ['posix', 'rm -r /g/t1', 't1'],
    ['posix', 'rm -rf /g/t2', 't2'],
    ['cmd', 'rmdir /s /q G:\\t3', 't3'],
    ['powershell', 'Remove-Item -Recurse G:\\t4', 't4'],
    ['powershell', 'Remove-Item G:\\t5\\in', 't5'],
  ];
  for (const [i, [shell, command, dir]] of cases.entries()) {
    // 온톨로지 폴더만 있어도 문구가 같고 이름은 나오지 않는다.
    const hidden = `/${dir}/in/${i % 2 ? '_context-protocol' : '_keep'}/x.md`;
    s.store.seed(hidden, { data: 'x' });
    const failed = await s.sh(command, { shell });
    assert.notEqual(failed.exit_code, 0, command);
    assert.match(failed.stderr, reason, command);
    assert.doesNotMatch(failed.stderr, /_keep|_context/, command);
    assert.equal(text(await s.store.read(hidden)), 'x', command);
  }

  // 보이는 항목이 남은 폴더에는 붙이지 않는다.
  s.store.seed('/mixed/_keep/x.md', { data: 'x' });
  s.store.seed('/mixed/a.md', { data: 'a' });
  const mixed = await s.sh('rmdir /g/mixed');
  assert.match(mixed.stderr, /Directory not empty/);
  assert.doesNotMatch(mixed.stderr, /hidden/);
  const tool = await s.call('fs_rmdir', { path: 'G:/t0/in' });
  assert.equal(tool.errno, 'ENOTEMPTY');
  assert.match(JSON.stringify(tool), reason);

  // 보이는 항목은 rm 처럼 먼저 휴지통으로 가고, 숨긴 폴더와 그 위의 폴더가 남는다.
  const partial = await s.sh('rm -r /g/mixed');
  assert.match(partial.stderr, reason);
  assert.equal((await s.sh('ls -A /g/mixed')).stdout, '');
  assert.equal(text(await s.store.read('/mixed/_keep/x.md')), 'x');
  assert.equal((await s.sh('cfs restore G:/mixed/a.md; cat /g/mixed/a.md')).stdout, 'restored G:/mixed/a.md\na');

  // 안내대로 옵션을 끄면 보이고 지울 수 있다.
  await s.sh('mount -o remount,show_private G:');
  assert.equal((await s.sh('ls /g/t1/in; rm -r /g/t1')).stderr, '');
});

test('_context-protocol 은 ontology 통로로 읽기만 한다', async () => {
  const s = await setup();
  assert.equal((await s.sh('cfs ontology')).stdout, 'G:/_context-protocol\n');
  assert.equal((await s.sh('cfs ontology G:')).stdout, 'SCHEMA.md\n');
  assert.equal((await s.sh('cfs ontology G:/SCHEMA.md')).stdout, 'alpha schema\n');
  assert.equal((await s.sh('cfs ontology /g/_context-protocol/SCHEMA.md')).stdout, 'alpha schema\n');
  assert.deepEqual((await s.call('fs_ontology')).result, ['G:/_context-protocol']);
  assert.equal((await s.call('fs_ontology', { path: 'G:/' })).result[0].path, 'G:/_context-protocol/SCHEMA.md');
  assert.equal((await s.call('fs_ontology', { path: 'G:/SCHEMA.md' })).content, 'alpha schema\n');

  const file = 'G:/_context-protocol/SCHEMA.md';
  for (const command of [
    `cat ${file}`, `echo x > ${file}`, `echo x >> ${file}`, `rm ${file}`, 'rm -r G:/_context-protocol',
    `mv ${file} G:/s.md`, `mv G:/docs/a.md G:/_context-protocol/a.md`, `cp ${file} G:/s.md`,
    'touch G:/_context-protocol/new', 'cfs symlink G:/_context-protocol G:/link', 'ls G:/_Context-Protocol',
  ]) {
    assert.notEqual((await s.sh(command)).exit_code, 0, command);
  }
  for (const [name, args] of [
    ['fs_read', { path: file }], ['fs_write', { path: file, content: 'x' }], ['fs_unlink', { path: file }],
    ['fs_rename', { from: file, to: 'G:/s.md' }],
  ] as const) {
    assert.equal((await s.call(name, args)).errno, 'EACCES', name);
  }
  assert.equal(new TextDecoder().decode(await s.store.read('/_context-protocol/SCHEMA.md')), 'alpha schema\n');
  // 통로는 `..` 로 밖에 나가지 않는다.
  assert.equal((await s.call('fs_ontology', { path: 'G:/../docs/a.md' })).errno, 'ENOENT');
});

test('도구 호출은 결과를 기다리지 않고 SSE 헤더를 보낸다', async () => {
  const s = await setup();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const read = s.store.readdir.bind(s.store);
  s.store.readdir = async (path) => (await held, read(path));
  const res = await s.send('tools/call', { name: 'exec', arguments: { command: 'ls /g/docs', shell: 'posix' } });
  assert.match(res.headers.get('content-type')!, /^text\/event-stream/);
  release();
  assert.match(await res.text(), /a\.md/);
});

const NOTICE = 'G: is a context-protocol workspace. Read G:/CONTEXT.md first; use cloud-fs only for it.';

test('ws_access: cloud-fs 인 마운트가 있으면 instructions 와 mount 출력에 안내가 나온다', async () => {
  const s = await setup('---\nws_access: cloud-fs\nws_access_source: "gdrive:r"\n---\n# 본문\n');
  assert.equal(s.hello.instructions, `${INTRO}\ncontext-protocol workspaces: G:\n${NOTICE}`);
  // initialize 때 판정한 결과를 세션이 기억해 다시 읽지 않는다.
  let reads = 0;
  const read = s.store.read.bind(s.store);
  s.store.read = async (...args) => (reads++, read(...args));
  for (let i = 0; i < 2; i++) assert.match((await s.sh('mount')).stdout, new RegExp(`^gdrive:r on G: .*\n${NOTICE}\n$`));
  assert.equal(reads, 0);
  assert.equal((await s.sh('mount --json')).stdout.includes('context-protocol'), false);
});

test('워크스페이스가 아니면 instructions 에 소개만 있고 mount 출력도 그대로다', async () => {
  for (const context of [undefined, '---\nws_backend: gdrive\n---\n', '---\nws_access: cloud-fs\nws_access_source: gdrive:other\n---\n']) {
    const s = await setup(context);
    assert.equal(s.hello.instructions, INTRO, context);
    assert.match((await s.sh('mount')).stdout, /^gdrive:r on G: [^\n]*\n$/, context);
  }
});

test('CONTEXT.md 를 읽지 못해도 initialize 와 mount 는 되고, 읽히면 안내가 나온다', async () => {
  const s = await setup();
  s.store.seed('/CONTEXT.md', { data: '---\nws_access: cloud-fs\n---\n' });
  const read = s.store.read.bind(s.store);
  s.store.read = async () => {
    throw new Error('service is down');
  };
  assert.equal((await s.initialize()).instructions, INTRO);
  s.store.read = read;
  assert.match((await s.initialize()).instructions, /Read G:\/CONTEXT\.md first/);
});

test('이름은 cloud-fs 이고, 드라이브를 부르는 말로 도구를 찾을 수 있다', async () => {
  const s = await setup();
  assert.equal(s.hello.serverInfo.name, 'cloud-fs');
  assert.equal(s.hello.serverInfo.title, 'cloud-fs');
  assert.equal(s.hello.serverInfo.description, INTRO);

  const { tools } = (await s.rpc('tools/list', {})) as { tools: { name: string; description: string }[] };
  const describe = (name: string) => tools.find((t) => t.name === name)!.description;
  for (const word of [
    '구글드라이브', '구글 드라이브', 'Google Drive', '원드라이브', 'OneDrive', ' 드라이브,', ' drive,', '파일시스템', 'file system',
    '탐색기', 'Explorer', '파인더', 'Finder', '공유 드라이브', 'shared drive', 'SharePoint', '파일,', '폴더', 'files', 'folders',
  ]) {
    assert.ok(describe('exec').includes(word), word);
  }
  for (const name of ['fs_read', 'fs_write', 'fs_readdir', 'fs_search']) {
    assert.ok(describe(name).includes('Google Drive / OneDrive (구글드라이브, 원드라이브)'), name);
  }
});
