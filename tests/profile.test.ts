import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSubstackClient, SubstackHttpError, SubstackTimeoutError } from '@alialf/substack-api';
import { normalizeUsername, profileUsername, profileInput } from '../src/features/profile/queue.js';
import { subscriptionAuthors, handleProfileJob, processProfile } from '../src/features/profile/worker.js';

const payload = { id: 123, handle: 'example', name: 'Example', bio: null,
  subscriberCount: '1K+', subscriberCountNumber: 1234, extraField: { preserved: true } };
const job = { id: 'job-1', data: { username: 'example' }, retryCount: 0, retryLimit: 2 };
const clientFor = (body: unknown, status = 200) => createSubstackClient({
  validate: 'strict', retries: 0, minDelayMs: 0,
  fetchImpl: async () => Response.json(body, { status }),
});
const fetchProfile = () => processProfile(job.data, undefined, clientFor(payload));
const subscription = (author: unknown) => ({ id: 1, user_id: payload.id,
  publication: { id: 999, name: 'Publication', author_id: 999, author } });

test('normalizes handles and profile URLs; supports old queue payloads', () => {
  for (const input of [' Example ', '@Example', 'https://substack.com/@Example/',
    'https://www.substack.com/@example?utm_source=test']) {
    assert.equal(normalizeUsername(input), 'example');
  }
  assert.equal(profileUsername({ profileUrl: 'https://substack.com/@Example' }), 'example');
});

test('rejects malformed jobs, unrelated URLs, and newsletter URLs', () => {
  for (const input of [null, 123, '', '@', '../example', 'example/posts',
    'https://evil.com/@example', 'https://example.substack.com',
    'https://substack.com@evil.com/@example', 'https://secret@substack.com/@example']) {
    assert.throws(() => normalizeUsername(input));
  }
  for (const input of [null, [], {}, { username: 42 }, { username: '', profileUrl: '@example' }]) {
    assert.throws(() => profileUsername(input));
  }
});

test('fetches by handle anonymously and preserves unknown response fields', async () => {
  const client = createSubstackClient({ cookie: 'secret', validate: 'strict', retries: 0,
    fetchImpl: async (input, init) => {
      assert.equal(String(input), 'https://substack.com/api/v1/user/example/public_profile');
      assert.equal(new Headers(init?.headers).get('cookie'), null);
      return Response.json(payload);
    } });
  const profile = await processProfile({ username: '@Example' }, undefined, client);
  assert.equal(profile.profileId, 123);
  assert.equal(profile.subscriberCount, 1234);
  assert.equal(profile.description, null);
  assert.deepEqual(profile.payload.extraField, { preserved: true });
});

test('does not invent numeric counts from display text and rejects invalid counts', async () => {
  const profile = await processProfile(job.data, undefined,
    clientFor({ ...payload, subscriberCountNumber: undefined }));
  assert.equal(profile.subscriberCount, null);
  for (const subscriberCountNumber of [-1, 1.5]) {
    await assert.rejects(processProfile(job.data, undefined,
      clientFor({ ...payload, subscriberCountNumber })), { name: 'SubstackValidationError' });
  }
});

test('invalid payload and missing profile fail terminally without saving', async () => {
  let saves = 0;
  const save = async () => { saves++; };
  const invalid = await handleProfileJob({ ...job, data: {} }, fetchProfile, save);
  assert.equal(invalid.status, 'deadletter');
  assert.equal(invalid.output.code, 'INVALID_USERNAME');
  const missing = await handleProfileJob(job, async () => {
    throw new SubstackHttpError(404, 'Not Found', 'https://substack.com', 'secret body', true);
  }, save);
  assert.equal(missing.status, 'deadletter');
  assert.equal(missing.output.httpStatus, 404);
  assert.equal(missing.output.willRetry, false);
  assert.ok(!JSON.stringify(missing).includes('secret body'));
  assert.equal(saves, 0);
});

test('unexpected API schema is actionable and never saved', async () => {
  const result = await handleProfileJob(job,
    () => processProfile(job.data, undefined, clientFor({ id: 123 })),
    async () => { assert.fail('must not save invalid data'); });
  assert.equal(result.status, 'deadletter');
  assert.equal(result.output.code, 'INVALID_PROFILE_RESPONSE');
});

test('SDK retries 429 and 5xx before handing the job to the queue', async () => {
  for (const status of [429, 500]) {
    let requests = 0;
    const client = createSubstackClient({ retries: 3, retryBaseDelayMs: 1,
      retryMaxDelayMs: 1, minDelayMs: 0, validate: 'strict',
      fetchImpl: async () => { requests++; return Response.json({}, { status }); } });
    const result = await handleProfileJob(job, () => processProfile(job.data, undefined, client));
    assert.equal(requests, 4);
    assert.equal(result.status, 'failed');
    assert.equal(result.output.code, `HTTP_${status}`);
    assert.equal(result.output.retryable, true);
    assert.equal(result.output.willRetry, true);
  }
});

test('timeout and rate limiting retain actionable failure details', async () => {
  for (const error of [new SubstackTimeoutError('https://substack.com', 15000),
    new SubstackHttpError(429, 'Too Many Requests', 'https://substack.com', '', false)]) {
    const result = await handleProfileJob(job, async () => { throw error; });
    assert.equal(result.status, 'failed');
    assert.equal(result.output.retryable, true);
    assert.equal(result.output.willRetry, true);
  }
});

test('successful jobs complete only after saving', async () => {
  let saved = false;
  const result = await handleProfileJob(job, fetchProfile, async (profile) => {
    assert.equal(profile.profileId, 123);
    saved = true;
    return true;
  });
  assert.equal(saved, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.output.saved, true);
});

test('temporary database failures retry, constraints fail terminally, and errors are sanitized', async () => {
  for (const [code, expected] of [['ECONNRESET', 'failed'], ['40001', 'failed'], ['23505', 'deadletter']]) {
    const result = await handleProfileJob(job, fetchProfile, async () => {
      throw Object.assign(new Error('secret connection information'), { code });
    });
    assert.equal(result.status, expected);
    assert.equal(result.output.code, 'DB_' + code);
    assert.equal(result.output.willRetry, expected === 'failed');
    assert.ok(!JSON.stringify(result).includes('secret'));
  }
  const exhausted = await handleProfileJob({ ...job, retryCount: 2 }, fetchProfile, async () => {
    throw Object.assign(new Error('disconnected'), { code: 'ECONNRESET' });
  });
  assert.equal(exhausted.output.willRetry, false);
  assert.equal(exhausted.output.attempt, 3);
});

test('interrupted jobs cannot save and remain eligible for queue retry', async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await handleProfileJob({ ...job, signal: controller.signal }, fetchProfile,
    async () => { assert.fail('must not save after cancellation'); });
  assert.equal(result.status, 'failed');
  assert.equal(result.output.code, 'JOB_INTERRUPTED');
});


test('subscription authors deduplicate self and retain valid IDs without usable handles', async () => {
  const profile = await fetchProfile();
  for (const subscriptions of [undefined, null, []]) {
    assert.deepEqual(subscriptionAuthors({ ...profile, payload: { ...payload, subscriptions } } as any), []);
  }
  const authors = [{ id: 10, handle: 'First' }, { id: 10, handle: 'first' }, { id: 20 }, { id: 30, handle: '../invalid' },
    { id: 123, handle: 'example' }, null, {}, { id: 0 }, { id: 1.5 }, { id: '40' }];
  profile.payload.subscriptions = authors.map(subscription) as any;
  assert.deepEqual(subscriptionAuthors(profile), [{ username: 'first', profileId: 10 }, { profileId: 20 }, { profileId: 30 }]);
});

test('ID-only and renamed profiles resolve by ID; mismatched identities fail', async () => {
  assert.deepEqual(profileInput({ profileId: 123 }), { profileId: 123 });
  for (const profileId of [0, -1, 1.5, NaN, Infinity, '123']) assert.throws(() => profileInput({ profileId }));
  const requests: string[] = [];
  const client = createSubstackClient({ validate: 'strict', retries: 0, minDelayMs: 0,
    fetchImpl: async input => {
      const url = String(input); requests.push(url);
      if (url.endsWith('/profile/123')) return new Response(null, { status: 301, headers: { location: '/@example' } });
      if (url.includes('/old/')) return Response.json({}, { status: 404 });
      return Response.json(payload);
    } });
  assert.equal((await processProfile({ profileId: 123 }, undefined, client)).username, 'example');
  assert.equal((await processProfile({ username: 'old', profileId: 123 }, undefined, client)).profileId, 123);
  assert.ok(requests.some(url => url.endsWith('/profile/123')));
  await assert.rejects(processProfile({ username: 'example', profileId: 456 }, undefined, client), { name: 'SubstackValidationError' });
});

test('refresh is explicit and strictly typed', () => {
  assert.deepEqual(profileInput({ username: '@Example', refresh: true }), { username: 'example', refresh: true });
  assert.deepEqual(profileInput({ profileId: 123, refresh: false }), { profileId: 123 });
  for (const refresh of ['true', 1, null]) assert.throws(() => profileInput({ profileId: 123, refresh }));
});
