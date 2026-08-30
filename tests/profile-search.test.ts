import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../api/app.js';
import { publicationCards } from '../api/profiles.js';

test('search API accepts Unicode, punctuation and blank text, rejecting long or duplicate input', async () => {
  const calls: string[] = [];
  const app = createApp({ listProfiles: async query => {
    calls.push(query.q ?? '');
    return { profiles: [], total: 0, totalPages: 0, page: query.page, pageSize: query.pageSize! };
  } });
  try {
    for (const q of ['', '  ', '@alialfredji', 'AI systems', 'café', "' & ! :*"]) {
      assert.equal((await app.inject(`/api/profiles?q=${encodeURIComponent(q)}&order=relevance`)).statusCode, 200);
      assert.equal(calls.at(-1), q);
    }
    for (const params of [`q=${'a'.repeat(201)}`, 'q=one&q=two', 'order=similarity']) {
      assert.equal((await app.inject(`/api/profiles?${params}`)).statusCode, 400);
    }
    assert.equal(calls.length, 6);
  } finally { await app.close(); }
});

test('publication cards deduplicate destinations, sanitize URLs and tolerate incomplete payloads', () => {
  assert.deepEqual(publicationCards(null), []);
  assert.deepEqual(publicationCards({}), []);
  assert.deepEqual(publicationCards([
    null, 'invalid', {}, { subdomain: 'javascript:alert(1)' },
    { name: ' Field notes ', subdomain: 'fieldnotes', hero_text: ' Practical writing. ', logo_url: 'https://example.com/logo.png' },
    { name: 'Duplicate', subdomain: 'fieldnotes' },
    { subdomain: 'fallback', custom_domain: 'user:password@example.com', logo_url: 'javascript:alert(1)' },
    { name: 'Custom', custom_domain: 'writing.example.com', logo_url: 'https://user:password@example.com/a.png' },
  ]), [
    { name: 'Field notes', url: 'https://fieldnotes.substack.com/', heroText: 'Practical writing.', imageUrl: 'https://example.com/logo.png' },
    { name: 'fallback', url: 'https://fallback.substack.com/', heroText: null, imageUrl: null },
    { name: 'Custom', url: 'https://writing.example.com/', heroText: null, imageUrl: null },
  ]);
});
