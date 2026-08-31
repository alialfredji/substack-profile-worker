import assert from 'node:assert/strict';
import { test } from 'node:test';
import { messageUrl } from '../frontend/src/profile-actions.js';

test('message links preserve the verified host, recipient ID and required name suffix', () => {
  assert.equal(messageUrl('353378041', 'Tom Spark'), 'https://open.substack.com/chat/dm/user/353378041-tom-spark');
  assert.equal(messageUrl('27855874', 'Simon Späti'), 'https://open.substack.com/chat/dm/user/27855874-simon-spati');
  assert.equal(messageUrl('9007199254740993', '  Alex & Jo!  '), 'https://open.substack.com/chat/dm/user/9007199254740993-alex-and-jo');
});

test('unusable names and IDs require a profile fallback instead of a generic or incorrect chat', () => {
  for (const name of ['', '   ', '🎨', '李明']) assert.equal(messageUrl('42', name), null);
  for (const id of ['', '0', '-1', '12/other', '1?user=2']) assert.equal(messageUrl(id, 'Alex'), null);
});

test('long display names respect Substack’s slug boundaries', () => {
  assert.equal(messageUrl('42', 'a'.repeat(60)), `https://open.substack.com/chat/dm/user/42-${'a'.repeat(48)}`);
  assert.equal(messageUrl('42', `${'a'.repeat(34)} Last Name`), `https://open.substack.com/chat/dm/user/42-${'a'.repeat(34)}`);
});
