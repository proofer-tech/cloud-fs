import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

process.env.PUBLIC_BASE_URL = 'https://cfs.example';
const { default: app } = await import('../src/index.js');

const NAMES = ['OPERATOR_INFO', 'QUIRY_WORKSPACE', 'QUIRY_SITE', 'QUIRY_TERMS_ITEM', 'QUIRY_PRIVACY_ITEM'];
beforeEach(() => NAMES.forEach((name) => delete process.env[name]));

const open = (path: string) => app.request(`https://cfs.example${path}`, { headers: { host: 'cfs.example', accept: 'text/html' } });

test('without operator settings the landing page names nobody and has no terms', async () => {
  const html = await (await open('/')).text();
  assert.match(html, /https:\/\/cfs\.example\/mcp/);
  assert.doesNotMatch(html, /quiry|href="\/terms"|href="\/privacy"|사업자등록번호|undefined/);
  assert.equal((await open('/terms')).status, 404);
  assert.equal((await open('/privacy')).status, 404);
});

test('operator settings add the footer, the terms pages and the inquiry widget', async () => {
  Object.assign(process.env, {
    OPERATOR_INFO: 'Acme <Inc>',
    QUIRY_WORKSPACE: 'acme',
    QUIRY_SITE: 'files',
    QUIRY_TERMS_ITEM: 't-1',
    QUIRY_PRIVACY_ITEM: 'p-1',
  });
  const html = await (await open('/')).text();
  assert.match(html, /Acme &lt;Inc&gt;/);
  assert.match(html, /data-workspace="acme" data-modules="chat,term" data-widget="files"/);
  assert.match(html, /href="\/terms"/);
  assert.match(await (await open('/terms')).text(), /data-quiry-term="t-1"/);
  assert.match(await (await open('/privacy')).text(), /https:\/\/term\.quiry\.me\/acme\/p-1/);
});
