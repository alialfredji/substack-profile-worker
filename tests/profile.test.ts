import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSubstackClient, SubstackHttpError, SubstackTimeoutError } from '@alialf/substack-api';
import { boss, database } from '../src/database.js';
import { enqueueProfile, normalizeUsername, profileUsername } from '../src/features/profile/queue.js';
import { enqueueSubscriptionAuthors, handleProfileJob, processProfile } from '../src/features/profile/worker.js';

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

test('missing, null, or empty subscriptions save without querying or enqueueing authors', async (t) => {
  t.mock.method(database, 'query', async () => { assert.fail('must not query authors'); });
  t.mock.method(boss, 'send', async () => { assert.fail('must not enqueue authors'); });
  for (const subscriptions of [undefined, null, []]) {
    let saved = false;
    const result = await handleProfileJob(job,
      () => processProfile(job.data, undefined, clientFor({ ...payload, subscriptions })),
      async () => { saved = true; });
    assert.equal(saved, true);
    assert.equal(result.status, 'completed');
  }
});

test('subscription discovery uses nested authors and skips duplicates, self, stored, and invalid authors', async (t) => {
  const queries: unknown[][] = [];
  const sends: unknown[][] = [];
  t.mock.method(database, 'query', async (...args: unknown[]) => {
    queries.push(args);
    return { rows: [{ profile_id: '30' }] };
  });
  t.mock.method(boss, 'send', async (...args: unknown[]) => { sends.push(args); return 'queued'; });
  const authors = [
    { id: 10, handle: '@First' }, { id: 10, handle: 'first' },
    { id: 20, handle: 'second' }, { id: 30, handle: 'stored' },
    { id: payload.id, handle: payload.handle },
    null, undefined, 'not an author', {}, { id: 40 }, { handle: 'missing-id' },
    { id: 0, handle: 'zero' }, { id: -1, handle: 'negative' },
    { id: 1.5, handle: 'fraction' }, { id: '50', handle: 'string-id' },
    { id: 60, handle: '' }, { id: 70, handle: '../invalid' },
  ];
  const profile = await processProfile(job.data, undefined,
    clientFor({ ...payload, subscriptions: authors.map(subscription) }));
  await enqueueSubscriptionAuthors(profile);
  assert.deepEqual(queries, [
    ['SELECT profile_id FROM profiles WHERE profile_id = ANY($1::bigint[])', [[10, 20, 30]]],
  ]);
  assert.deepEqual(sends, [
    ['profile', { username: 'first', profileId: 10 }, { id: '00000000-0000-8000-8000-00000000000a' }],
    ['profile', { username: 'second', profileId: 20 }, { id: '00000000-0000-8000-8000-000000000014' }],
  ]);
});

test('enqueue preserves optional profile IDs and keeps username-only jobs compatible', async (t) => {
  const sends: unknown[][] = [];
  t.mock.method(boss, 'send', async (...args: unknown[]) => { sends.push(args); return 'queued'; });
  await enqueueProfile({ username: '@Example' });
  await enqueueProfile({ username: '@Example', profileId: 123 });
  await enqueueProfile({ username: 'renamed', profileId: 123 });
  await enqueueProfile({ username: 'largest-id', profileId: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(sends, [
    ['profile', { username: 'example' }],
    ['profile', { username: 'example', profileId: 123 }, { id: '00000000-0000-8000-8000-00000000007b' }],
    ['profile', { username: 'renamed', profileId: 123 }, { id: '00000000-0000-8000-8000-00000000007b' }],
    ['profile', { username: 'largest-id', profileId: Number.MAX_SAFE_INTEGER }, { id: '00000000-0000-8000-801f-ffffffffffff' }],
  ]);
  for (const profileId of [0, -1, 1.5, NaN, Infinity]) {
    assert.throws(() => enqueueProfile({ username: 'example', profileId }));
  }
});

test('enqueue failures happen after saving and retry with sanitized failure details', async () => {
  for (const [code, status] of [['ECONNRESET', 'failed'], ['42501', 'deadletter']]) {
    const events: string[] = [];
    const result = await handleProfileJob(job, fetchProfile,
      async () => { events.push('save'); },
      async () => {
        events.push('enqueue');
        throw Object.assign(new Error('secret queue connection details'), { code });
      });
    assert.deepEqual(events, ['save', 'enqueue']);
    assert.equal(result.status, status);
    assert.equal(result.output.stage, 'enqueue');
    assert.equal(result.output.saved, true);
    assert.equal(result.output.willRetry, status === 'failed');
    assert.ok(!JSON.stringify(result).includes('secret'));
  }
  const result = await handleProfileJob(job, fetchProfile, async () => {}, async () => {});
  assert.equal(result.status, 'completed');
});

test('save failures and cancellation prevent author enqueueing', async () => {
  const mustNotEnqueue = async () => { assert.fail('must not enqueue authors'); };
  const failure = await handleProfileJob(job, fetchProfile, async () => {
    throw Object.assign(new Error('disconnected'), { code: 'ECONNRESET' });
  }, mustNotEnqueue);
  assert.equal(failure.output.stage, 'save');
  assert.equal(failure.status, 'failed');

  const controller = new AbortController();
  const cancelled = await handleProfileJob({ ...job, signal: controller.signal }, fetchProfile,
    async () => { controller.abort(); }, mustNotEnqueue);
  assert.equal(cancelled.status, 'failed');
  assert.equal(cancelled.output.code, 'JOB_INTERRUPTED');
  assert.equal(cancelled.output.saved, true);
});
