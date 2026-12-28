import assert from 'node:assert/strict';
import { createDecipheriv, hkdfSync } from 'node:crypto';
import { test } from 'node:test';
import { seal, unseal } from '../src/server/crypto.js';

process.env.TOKEN_SECRET = 'test-secret-test-secret-test-secret';

test('seal round-trips, and a token cannot be replayed as another type or altered', () => {
  const t = seal('at', { em: 'a@b.c' });
  assert.deepEqual(unseal('at', t), { em: 'a@b.c' });
  assert.equal(unseal('rt', t), null);
  assert.equal(unseal('at', t.slice(0, -2) + (t.endsWith('AA') ? 'BB' : 'AA')), null);
});

test('keys differ from gdrive-mcp even with the same secret', () => {
  const raw = Buffer.from(seal('at', { n: 1 }), 'base64url');
  const key = Buffer.from(hkdfSync('sha256', process.env.TOKEN_SECRET!, 'proofer-gdrive-mcp/v1', 'token:at', 32));
  const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(-16));
  d.update(raw.subarray(12, -16));
  assert.throws(() => d.final());
});

test('GOOGLE_CLIENT_SECRET is never used in place of TOKEN_SECRET', () => {
  const saved = process.env.TOKEN_SECRET;
  delete process.env.TOKEN_SECRET;
  process.env.GOOGLE_CLIENT_SECRET = 'gsecret';
  assert.throws(() => seal('at', {}), /TOKEN_SECRET/);
  process.env.TOKEN_SECRET = saved;
});
