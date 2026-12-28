import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { extract, extractKind } from '../src/extract/extract.js';

test('office files are read as text', async () => {
  const docx = zipSync({ 'word/document.xml': strToU8('<w:document><w:p><w:r><w:t>본문 &amp; 끝</w:t></w:r></w:p></w:document>') });
  assert.equal(extractKind({ name: 'a.docx', mimeType: 'application/octet-stream' }), 'docx');
  assert.equal((await extract('docx', docx)).text, '본문 & 끝');
});
