import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.TOKEN_SECRET = 'test-secret-test-secret-test-secret';

const { MemoryBlobStore } = await import('../src/store/memory.js');
const { MountStore } = await import('../src/store/mounts.js');
const { TeamStore } = await import('../src/store/teams.js');
const { UserMountTable } = await import('../src/mounts/resolver.js');
const { MountService } = await import('../src/mounts/service.js');
const { TeamService } = await import('../src/mounts/teams.js');
const { userControl } = await import('../src/mounts/control.js');
const { mountRoutes } = await import('../src/server/mount-routes.js');
const { MemoryAdapter } = await import('../src/adapters/memory/index.js');
const { createRegistry } = await import('../src/commands/index.js');
const { exec } = await import('../src/shell/exec.js');
const { resolvePath } = await import('../src/vfs/path.js');
import type { ExecOptions } from '../src/shell/exec.js';
import type { Dialect } from '../src/vfs/errors.js';

const user = { sub: '1', email: 'me@proofer.tech' };
const text = (data: Uint8Array) => new TextDecoder().decode(data);

/** 서비스 대신 가짜를 쓴다. 루트 이름이 같은 마운트는 같은 메모리 드라이브다. */
async function setup() {
  const blobs = new MemoryBlobStore();
  const provider = {
    service: 'gdrive' as const,
    defaultDrive: 'G',
    authorizeUrl: ({ state }: { state: string }) => `https://consent.example/?${new URLSearchParams({ state })}`,
    exchange: async (value: string) => ({ email: value, refreshToken: `rt:${value}` }),
    refresh: async (token: string) => ({ accessToken: `at:${token.slice(3)}`, expiresIn: 3600 }),
    resolveRoot: async (_token: string, request: { drive?: string; folder?: string }) => {
      const name = `${request.drive ?? 'My Drive'}${request.folder ?? ''}`;
      return { folderId: name, name };
    },
    canAccess: async () => true,
  };
  const drives = new Map<string, InstanceType<typeof MemoryAdapter>>();
  const drive = (name: string) => {
    if (!drives.has(name)) drives.set(name, new MemoryAdapter());
    return drives.get(name)!;
  };
  const mounts = new MountStore(blobs);
  const teams = new TeamStore(blobs);
  const deps = { mounts, teams, providers: { gdrive: provider }, baseUrl: () => 'https://cfs.example' };
  const service = new MountService(deps);
  const teamService = new TeamService(teams);
  const app = mountRoutes(service);
  const table = new UserMountTable(deps, { gdrive: ({ root }) => drive(root.name) }, user);
  const registry = createRegistry();
  const options: ExecOptions = { mounts: table, control: userControl(user, table, service, teamService), registry };

  const run = async (command: string, shell: Dialect = 'posix', extra: Partial<ExecOptions> = {}) => {
    const result = await exec(command, { ...options, ...extra }, shell);
    table.forget();
    return { ...result, out: text(result.stdout) };
  };
  const out = async (command: string, shell: Dialect = 'posix', extra: Partial<ExecOptions> = {}) => {
    const result = await run(command, shell, extra);
    assert.deepEqual([result.stderr, result.exitCode], ['', 0], command);
    return result.out;
  };
  /** 마운트 명령이 낸 링크로 동의를 마친다. */
  const approve = async (command: string, shell: Dialect = 'posix', extra: Partial<ExecOptions> = {}) => {
    const printed = await out(command, shell, extra);
    const state = new URL(printed.trim().split('\n').at(-1)!).searchParams.get('state')!;
    const res = await app.request(`/gdrive/callback?${new URLSearchParams({ code: user.email, state })}`);
    assert.equal(res.status, 200, await res.clone().text());
  };
  return { run, out, approve, drive, options };
}

test('posix: mount, ls /, remount, umount', async () => {
  const s = await setup();
  await s.approve('mount gdrive');
  await s.approve('mount -o ro,show_private "gdrive:팀 프루퍼/프로젝트" S:');
  await s.approve('mount -t gdrive T:');
  assert.equal(await s.out('ls /'), 'g\ns\nt\n');
  assert.match(await s.out('mount'), /gdrive:팀 프루퍼\/프로젝트 on S: type gdrive \(ro,show_private,account=me@proofer\.tech\)/);
  await s.out('mount -o remount,rw /s');
  assert.match(await s.out('mount'), /on S: type gdrive \(rw,show_private/);
  // 지운 드라이브는 같은 exec 안에서 바로 안 보이고, 서 있었으면 가상 루트로 나간다.
  assert.equal(await s.out('cd /t; umount T: s; pwd; ls /'), '/\ng\n');
  assert.equal((await s.run('umount T:')).exitCode, 1);
  assert.match((await s.run('mount gdrive G:')).stderr, /File exists/);
  assert.match((await s.run('mount ftp:/x')).stderr, /unknown drive source/);
});

test('cmd: net use, subst', async () => {
  const s = await setup();
  await s.approve('net use G: \\\\gdrive\\팀\\자료 /ro', 'cmd');
  await s.approve('subst H: gdrive:/메모', 'cmd');
  await s.approve('net use * gdrive', 'cmd');
  assert.match(await s.out('net use', 'cmd'), /OK {11}G: {8}\\\\gdrive\\팀\\자료 {2}\(ro,hide_private/);
  assert.equal(await s.out('subst', 'cmd'), 'G:\\: => gdrive:팀/자료\nH:\\: => gdrive:My Drive/메모\nI:\\: => gdrive:My Drive\n');
  assert.equal(await s.out('net use G: /delete', 'cmd'), 'G: was deleted successfully.\n');
  await s.out('subst H: /d', 'cmd');
  assert.equal(await s.out('net use /json', 'cmd').then((o) => JSON.parse(o).length), 1);
  // 판정이 auto 여도 posix 로 받아 같은 일을 한다.
  await s.out('net use I: /delete');
  assert.equal(await s.out('ls /'), '');
});

test('PowerShell: New-PSDrive, Get-PSDrive, Remove-PSDrive', async () => {
  const s = await setup();
  await s.approve('New-PSDrive -Name G -PSProvider gdrive -Root "팀/자료" -ReadOnly', 'powershell');
  await s.approve('mount H gdrive', 'powershell');
  const shown = await s.out('Get-PSDrive', 'powershell');
  assert.match(shown, /Name Provider Mode Root/);
  assert.match(shown, /G +gdrive +ro +팀\/자료/);
  assert.equal(await s.out('gdr -Name H | Select-Object -ExpandProperty Root', 'powershell'), 'My Drive\n');
  await s.out('Remove-PSDrive G, H', 'powershell');
  assert.equal(await s.out('Get-PSDrive', 'powershell'), '');
});

test('findmnt, df, mountvol 은 현재 워크스페이스의 마운트 목록을 보인다', async () => {
  const s = await setup();
  assert.equal(await s.out('findmnt'), '');
  assert.equal(await s.out('mountvol', 'cmd'), '');
  await s.approve('mount gdrive G:');
  await s.approve('mount -o ro "gdrive:팀/자료" S:');
  s.drive('My Drive').seed('/a.txt', { data: 'a\n' });

  assert.match(await s.out('findmnt'), /^TARGET +SOURCE +FSTYPE +OPTIONS\nG: +gdrive:My Drive +gdrive +rw,.*\nS: +gdrive:팀\/자료 +gdrive +ro,.*\n$/);
  assert.match(await s.out('findmnt -n /s'), /^S: [^\n]*\n$/);
  assert.equal(JSON.parse(await s.out('findmnt -J')).length, 2);
  assert.equal((await s.run('findmnt Z:')).exitCode, 1);

  assert.match(await s.out('df -h'), /^Filesystem +Size +Used +Avail +Use% +Mounted on\ngdrive:My Drive +- +- +- +- +G:\ngdrive:팀\/자료 .* S:\n$/);
  assert.match(await s.out('df -T /g/a.txt'), /^Filesystem +Type [^\n]*\ngdrive:My Drive +gdrive [^\n]*G:\n$/);
  assert.equal(JSON.parse(await s.out('cd /s; df --json .')).length, 1);
  const missing = await s.run('df /g/none /s');
  assert.equal(missing.exitCode, 1);
  assert.match(missing.stderr, /No such file or directory/);
  assert.match(missing.out, / S:\n$/);

  const volumes = '    gdrive:My Drive\n        G:\\\n\n    gdrive:팀/자료\n        S:\\\n\n';
  assert.equal(await s.out('mountvol', 'cmd'), volumes);
  assert.equal(await s.out('mountvol', 'powershell'), volumes);
  assert.equal((await s.run('mountvol G: /d', 'cmd')).exitCode !== 0, true);
  assert.match(await s.out('findmnt'), /G:/);

  // 다른 워크스페이스에서는 그 워크스페이스의 표만 보인다.
  await s.out('cfs team create proofer');
  assert.equal(await s.out('cfs ws use proofer > /dev/null; findmnt; mountvol'), '');
});

test('cfs ws 와 팀 관리: 문자는 워크스페이스마다 따로다', async () => {
  const s = await setup();
  await s.approve('mount gdrive G:');
  s.drive('My Drive').seed('/mine.txt', { data: 'mine\n' });
  await s.out('cfs team create proofer');
  await s.out('cfs team add proofer you@example.com; cfs team promote proofer you@example.com');
  assert.equal(await s.out('cfs team ls'), 'proofer  (admin)\n');
  assert.equal(await s.out('cfs team ls proofer'), 'me@proofer.tech  (admin)\nyou@example.com  (admin)\n');
  await s.out('cfs team remove proofer you@example.com');
  assert.equal(await s.out('cfs ws ls'), '* me\n  proofer  (admin)\n');

  await s.approve('cfs ws use proofer > /dev/null; mount gdrive:shared G:');
  s.drive('shared').seed('/ours.txt', { data: 'ours\n' });
  const moved = await s.run('cd /g; cfs ws use proofer; pwd; ls /g');
  assert.equal(moved.out, 'workspace: proofer\n/\nours.txt\n');
  assert.equal(moved.workspace, 'proofer');
  assert.equal(await s.out('ls /g; cfs ws use proofer; ls /g; cfs ws use me; ls /g'), 'mine.txt\nworkspace: proofer\nours.txt\nworkspace: me\nmine.txt\n');
  assert.equal(await s.out('ls cfs://proofer/G/; cat /g/mine.txt'), 'ours.txt\nmine\n');
  assert.match((await s.run('cfs ws use nope')).stderr, /Permission denied/);
  assert.match((await s.run('cfs team add nope a@b.co')).stderr, /Permission denied/);
});

async function mounted() {
  const s = await setup();
  await s.approve('mount gdrive G:');
  const drive = s.drive('My Drive');
  drive.seed('/docs/a.md', { data: 'alpha\n' });
  drive.seed('/docs/gdoc', { kind: 'native', data: '# title\n' });
  drive.seed('/ro.txt', { data: 'x', readOnly: true });
  return { ...s, store: drive };
}

test('cfs trash ls, restore', async () => {
  const s = await mounted();
  await s.out('rm /g/docs/a.md');
  const listed = JSON.parse(await s.out('cfs trash ls --json'));
  assert.equal(listed[0].originalPath, 'G:/docs/a.md');
  assert.match(await s.out('cfs trash ls G:'), /G:\/docs\/a\.md\n$/);
  assert.equal(await s.out('cfs restore /g/docs/a.md; cat /g/docs/a.md'), 'restored G:/docs/a.md\nalpha\n');
  await s.out('rm /g/docs/a.md');
  const [{ id }] = JSON.parse(await s.out('cfs trash ls --json'));
  assert.equal(await s.out(`cfs restore ${id}`), 'restored G:/docs/a.md\n');
  assert.match((await s.run('cfs restore G:/docs/a.md')).stderr, /not in the trash/);
});

test('cfs restore by path picks the latest only when the deletion times tell', async () => {
  const s = await mounted();
  const trash = (s.store as any).trash as { node: { id: string }; at?: string }[];
  await s.out('echo old > /g/p.txt; rm /g/p.txt; echo new > /g/p.txt; rm /g/p.txt');
  const [old, latest] = trash.map((t) => t.node.id);

  // Google My Drive items come without trashedTime.
  for (const times of [[undefined, undefined], ['2026-12-01T00:00:00Z', undefined], ['2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z']]) {
    times.forEach((at, i) => (trash[i]!.at = at));
    const refused = await s.run('cfs restore G:/p.txt');
    assert.equal(refused.exitCode, 1);
    assert.equal(refused.out, '');
    assert.match(refused.stderr, /nothing restored/);
    for (const id of [old, latest]) assert.ok(refused.stderr.includes(`${id}  `), refused.stderr);
    assert.equal(trash.length, 2);
  }

  trash[0]!.at = '2026-12-01T00:00:00Z';
  trash[1]!.at = '2026-12-02T00:00:00Z';
  const picked = await s.run('cfs restore G:/p.txt');
  assert.match(picked.stderr, /restoring the latest/);
  assert.equal(await s.out('cat /g/p.txt; rm /g/p.txt'), 'new\n');

  for (const t of trash) t.at = undefined;
  assert.equal(await s.out(`cfs restore ${old}; cat /g/p.txt`), 'restored G:/p.txt\nold\n');
  // A single match needs no time.
  assert.equal(await s.out('mv /g/p.txt /g/q.txt; cfs restore G:/p.txt; cat /g/p.txt'), 'restored G:/p.txt\nnew\n');
});

test('cfs search, text, export, url, upload-url', async () => {
  const s = await mounted();
  assert.equal(await s.out('cfs search alpha'), 'G:/docs/a.md\n');
  assert.equal((await s.run('cfs search zzz /g/docs')).exitCode, 1);
  assert.equal(await s.out('cd /g/docs; cfs text a.md'), 'alpha\n');
  assert.equal(await s.out('cfs export /g/docs/gdoc md > /g/out.md; cat /g/out.md'), '# title\n');
  assert.match(await s.out('cfs url /g/docs/a.md'), /^memory:\/\/mem\d+\n$/);
  assert.equal(
    await s.out('cfs upload-url G:/docs/big.bin --size 10', 'powershell'),
    'PUT memory://upload/docs/big.bin\ncontent-type: application/octet-stream\ncontent-length: 10\n',
  );
  assert.match((await s.run('cfs upload-url G:/ro.txt')).stderr, /Permission denied/);
  await s.out('mount -o remount,ro G:');
  assert.match((await s.run('cfs upload-url G:/new.bin')).stderr, /Read-only/);
});

test('권한 보기는 읽기 전용 여부만 보이고 바꾸지 않는다', async () => {
  const s = await mounted();
  assert.match(await s.out('ls -l /g/ro.txt'), /^-r--r--r--/);
  assert.equal(await s.out('icacls G:\\ro.txt G:\\docs\\a.md', 'cmd'), 'G:\\ro.txt cfs:(R)\nG:\\docs\\a.md cfs:(R,W)\n\nSuccessfully processed 2 files; Failed processing 0 files\n');
  assert.match(await s.out('icacls /g/docs /t'), /G:\/docs\/gdoc cfs:\(R\)\n[\s\S]*3 files/);
  for (const change of ['icacls G:/ro.txt /grant everyone:F', 'icacls G:/ro.txt /remove:g x', 'cacls G:/ro.txt /e']) {
    const result = await s.run(change, 'cmd');
    assert.equal(result.exitCode, 1, change);
    assert.match(result.stderr, /only shows permissions/, change);
  }
  assert.match(await s.out('Get-Acl G:/ro.txt', 'powershell'), /G:\\ro\.txt cfs +Read\n/);
  assert.match(await s.out('Get-ChildItem G:/docs -File | Get-Acl', 'powershell'), /a\.md +cfs +Read, Write/);
  assert.match(await s.out('getfacl /g/ro.txt'), /user::r--\ngroup::r--/);
  assert.match((await s.run('chmod +w /g/ro.txt')).stderr, /command not found/);
});

test('기본 연산이 exec 안에서 명령으로 불린다', async () => {
  const s = await mounted();
  const stat = JSON.parse(await s.out('cfs stat G:/docs/a.md'));
  const written = JSON.parse(await s.out(`cfs write G:/docs/a.md --if-version ${stat.version} --data one`));
  assert.equal(written.path, 'G:/docs/a.md');
  assert.equal(written.conflict, undefined);
  // 낡은 판이면 원본을 두고 복사본에 쓴다.
  const stale = await s.run(`echo two | cfs write G:/docs/a.md --if-version=${stat.version}`);
  assert.equal(JSON.parse(stale.out).path, 'G:/docs/a (1).md');
  assert.match(stale.stderr, /cfs: conflict/);
  assert.equal(await s.out('cfs read G:/docs/a.md; cfs read "G:/docs/a (1).md" --offset 1 --length 2'), 'onewo');
  const empty = await s.run('cfs write G:/docs/a.md');
  assert.equal(empty.exitCode, 2);
  assert.equal(await s.out('cfs read G:/docs/a.md'), 'one');

  await s.out('cfs mkdir G:/n; cfs create G:/n/c.txt --exclusive --data c; cfs copy G:/n/c.txt G:/n/d.txt');
  await s.out('cfs rename G:/n/d.txt G:/n/e.txt; cfs utimens G:/n/e.txt 2020-01-01T00:00:00Z');
  assert.equal(JSON.parse(await s.out('cfs readdir G:/n')).map((e: { name: string }) => e.name).join(), 'c.txt,e.txt');
  await s.out('cfs symlink G:/n/c.txt G:/n/l');
  assert.equal(JSON.parse(await s.out('cfs readlink G:/n/l')).target, 'G:/n/c.txt');
  await s.out('cfs unlink G:/n/l; cfs unlink G:/n/c.txt; cfs unlink G:/n/e.txt; cfs rmdir G:/n');
  assert.ok(JSON.parse(await s.out('cfs trash_list')).length >= 4);
  assert.ok(JSON.parse(await s.out('cfs versions G:/docs/a.md')).length > 1);
  assert.ok(JSON.parse(await s.out('cfs quota G:')).used > 0);
  assert.ok(JSON.parse(await s.out('cfs changes G:')).cursor);
  assert.equal((await s.run('cfs create G:/docs/a.md --exclusive')).exitCode, 1);
  assert.equal((await s.run('cfs nope')).exitCode, 2);
});

test('관리 통로가 없는 실행은 마운트를 바꾸지 않는다', async () => {
  const s = await setup();
  const result = await s.run('mount', 'posix', { control: undefined, cwd: resolvePath('/') });
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /cannot be managed here/);
});
