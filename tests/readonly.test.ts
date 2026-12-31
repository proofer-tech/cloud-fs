import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createRegistry } from '../src/commands/index.js';
import { PARSERS } from '../src/shell/exec.js';
import { isReadOnly } from '../src/shell/readonly.js';

const registry = createRegistry();
const ro = (source: string, shell: 'auto' | 'posix' | 'cmd' | 'powershell' = 'posix') =>
  isReadOnly(source, shell, registry, (dialect, s) => PARSERS[dialect](s));

test('읽기만 하는 줄은 줄을 서지 않는다', () => {
  for (const line of [
    'cat G:/a.md',
    'ls -la G:/ | head -5',
    'grep -rn 결정 G:/프로젝트 2>/dev/null',
    'find G:/ -name "*.md" | wc -l',
    'mount',
    'cfs ontology access',
    'cfs ws ls',
    'cat a.md && echo done || echo fail',
    'sort a.txt | uniq -c',
  ]) assert.equal(ro(line), true, line);
  assert.equal(ro('dir G:\\', 'cmd'), true);
  assert.equal(ro('type a.md', 'cmd'), true);
  assert.equal(ro('Get-ChildItem G:/ | Select-Object -First 3', 'powershell'), true);
});

test('쓰거나 위치를 바꾸거나 모르는 것은 줄을 선다', () => {
  for (const line of [
    'cd G:/',
    'cat a > b',
    'echo x >> G:/log.md',
    'cp a b',
    'rm a',
    'sed -i s/a/b/ f',
    'find . -name x -delete',
    'find . -exec rm {} ;',
    'sort -o out.txt in.txt',
    'mount -t gdrive x G:',
    'cfs ws use proofer',
    'cfs write a',
    'cat a | tee b',
    'ls; mkdir x',
    'xargs rm',
    '$CMD a',
    '',
  ]) assert.equal(ro(line), false, line);
  assert.equal(ro('cd G:\\', 'cmd'), false);
  assert.equal(ro('Set-Location G:/', 'powershell'), false);
  assert.equal(ro('Get-Content a | Out-File b', 'powershell'), false);
});
