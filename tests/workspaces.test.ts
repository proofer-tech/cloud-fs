import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryAdapter } from '../src/adapters/memory/index.js';
import type { MountEntry, UserMountTable } from '../src/mounts/resolver.js';
import { contextWorkspaces, declaresWorkspace } from '../src/mounts/workspaces.js';
import type { Mount } from '../src/store/mounts.js';
import { VfsError } from '../src/vfs/errors.js';

const mount = (name: string, service: Mount['service'] = 'gdrive'): Mount => ({ service, root: { folderId: name, name }, mode: 'rw', hidePrivate: true });
const doc = (...lines: string[]) => `---\n${lines.join('\n')}\n---\n본문\n`;
const team = mount('팀 프루퍼');

test('판정: ws_access 가 cloud-fs 일 때만 워크스페이스다', () => {
  // 실제 워크스페이스의 frontmatter 꼴.
  const real = ['type: document', 'subject:', '  - "[[context-workspace]]"', 'ws_backend: gdrive', 'ws_rel_path: 공유 드라이브/팀 프루퍼'];
  assert.equal(declaresWorkspace(doc(...real), team), false);
  assert.equal(declaresWorkspace(doc(...real, 'ws_access: cloud-fs'), team), true);
  assert.equal(declaresWorkspace(doc("ws_access: 'cloud-fs' # 접근 경로"), team), true);
  assert.equal(declaresWorkspace(`\uFEFF${doc('ws_access: cloud-fs').replaceAll('\n', '\r\n')}`, team), true);
  assert.equal(declaresWorkspace(doc('ws_access: connector'), team), false);
  assert.equal(declaresWorkspace(doc('other:', '  ws_access: cloud-fs'), team), false);
  assert.equal(declaresWorkspace('본문\nws_access: cloud-fs\n', team), false);
  assert.equal(declaresWorkspace(`${doc('type: document')}ws_access: cloud-fs\n`, team), false);
});

test('판정: ws_access_source 는 마운트 원본과 같아야 한다', () => {
  const check = (source: string, at: Mount) => declaresWorkspace(doc('ws_access: cloud-fs', `ws_access_source: ${source}`), at);
  assert.equal(check('"gdrive:팀 프루퍼"', team), true);
  assert.equal(check('gdrive:팀 프루퍼/', team), true);
  assert.equal(check('"gdrive:팀 프루퍼"'.normalize('NFD'), team), true);
  assert.equal(check('', team), true);
  assert.equal(check('gdrive:다른 팀', team), false);
  assert.equal(check('gdrive:팀 프루퍼/프로젝트', team), false);
  assert.equal(check('onedrive:팀 프루퍼', team), false);
  assert.equal(check('팀 프루퍼', team), false);
  assert.equal(check('gdrive:/메모', mount('My Drive/메모')), true);
  assert.equal(check('gdrive:', mount('My Drive')), true);
  assert.equal(check('onedrive:OneDrive', mount('OneDrive', 'onedrive')), true);
  assert.equal(check('onedrive:/a', mount('OneDrive/a', 'onedrive')), true);
});

test('판정: 깨진 frontmatter 는 워크스페이스가 아니다', () => {
  for (const text of [
    '',
    '---\nws_access: cloud-fs\n',
    doc('ws_access: "cloud-fs'),
    doc('ws_access: cloud-fs', '깨진 줄'),
    doc('ws_access: cloud-fs', 'ws_access: cloud-fs'),
    doc('ws_access: cloud-fs', 'ws_access_source: "gdrive:팀 프루퍼'),
    doc('ws_access:cloud-fs'),
  ]) {
    assert.equal(declaresWorkspace(text, team), false, text);
  }
});

test('마운트마다 한 번만 읽고, 일시 오류와 늦은 응답은 기억하지 않는다', async () => {
  const reads: string[] = [];
  const drive = (name: string, context?: string, fail?: () => Promise<never>) => {
    const ops = new MemoryAdapter();
    if (context !== undefined) ops.seed('/CONTEXT.md', { data: context });
    const read = ops.read.bind(ops);
    ops.read = async (...args) => {
      reads.push(name);
      return fail ? fail() : read(...args);
    };
    return ops;
  };
  const drives: Record<string, MemoryAdapter> = {
    A: drive('A', doc('ws_access: cloud-fs')),
    B: drive('B'),
    C: drive('C', '', async () => {
      throw new VfsError('EPERM', 'C:/');
    }),
    D: drive('D', '', () => new Promise<never>(() => {})),
  };
  const table = {
    entries: async () => Object.keys(drives).map((d): MountEntry => ({ ...mount(d), drive: d, isDefault: false })),
    get: async (d: string) => drives[d],
  } as unknown as UserMountTable;
  let saved: Record<string, boolean> = {};
  const marks = { read: async () => saved, add: async (more: Record<string, boolean>) => void (saved = { ...saved, ...more }) };

  assert.deepEqual(await contextWorkspaces(table, undefined, marks, 20), ['A']);
  assert.deepEqual(reads.splice(0).sort(), ['A', 'B', 'C', 'D']);
  assert.deepEqual(await contextWorkspaces(table, undefined, marks, 20), ['A']);
  assert.deepEqual(reads.sort(), ['C', 'D']);
});
