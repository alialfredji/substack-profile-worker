import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSubstackClient } from '@alialf/substack-api';
import { discoveredProfiles, discoveryId, discoveryList, fetchDiscovery } from '../src/features/discovery/worker.js';
import { lists, type DiscoveryList } from '../src/features/discovery/queue.js';
import { createQueueClient, createTransportHooks, discoverySubstack, retryAfterDate } from '../src/substack.js';
import { database } from '../src/database.js';
import { Deferred } from '../src/work.js';

const response = (users: unknown[], list: DiscoveryList = 'subscribers') => ({ subscriberLists: [{ id: list, groups: [{ users }] }] });

test('each list deduplicates people and preserves ID-only profiles', () => {
  assert.deepEqual(discoveredProfiles(response([{ id: 1 }, { id: 2, handle: '@Example' }, { id: 3 }, { id: 2, handle: 'example' }]), 1, 'subscribers'),
    [{ profileId: 2, username: 'example' }, { profileId: 3 }]);
  assert.deepEqual(discoveredProfiles(response([]), 1, 'subscribers'), []);
});

test('each Discovery fetch requests only its list by numeric ID and validates the raw SDK response', async t => {
  const calls: string[] = [];
  const controller = new AbortController();
  t.mock.method(discoverySubstack.http, 'requestRaw', async (path: string, options: any) => {
    calls.push(options.query.lists);
    assert.equal(path, '/api/v1/user/1/subscriber-lists');
    assert.equal(options.cookie, null);
    assert.equal(options.signal, controller.signal);
    return response([{ id: 2 }], options.query.lists);
  });
  for (const list of lists) assert.deepEqual(await fetchDiscovery(1, list, controller.signal), [{ profileId: 2 }]);
  assert.deepEqual(calls, lists);
});

test('missing/duplicate lists, malformed groups, and invalid IDs are not empty successes', () => {
  for (const data of [null, {}, { subscriberLists: [] }, response([], 'followers'),
    { subscriberLists: [...response([]).subscriberLists, response([]).subscriberLists[0]] },
    response([{ id: -1 }]), response([{ id: 1.5 }]), response([{}]),
    { subscriberLists: lists.map(id => ({ id, groups: [{}] })) }]) {
    assert.throws(() => discoveredProfiles(data, 1, 'subscribers'), { name: 'SubstackValidationError' });
  }
  for (const input of [null, {}, { profileId: '1' }, { profileId: 0 }]) assert.throws(() => discoveryId(input));
  assert.equal(discoveryList({ profileId: 1 }), null, 'legacy jobs have no list');
  for (const list of lists) assert.equal(discoveryList({ profileId: 1, list }), list);
  for (const list of [null, '', 'all', 'subscribers,followers,following', 1]) {
    assert.throws(() => discoveryList({ profileId: 1, list }));
  }
});

test('Discovery spaces protected list requests by at least one second without changing profile pacing', { timeout: 5000 }, async t => {
  const client = createQueueClient('discovery', { SUBSTACK_MIN_DELAY_MS: '0' });
  const profile = createQueueClient('profile', { SUBSTACK_MIN_DELAY_MS: '0' });
  const slower = createQueueClient('discovery', { SUBSTACK_MIN_DELAY_MS: '2000' });
  const starts: number[] = [];
  let active = 0;
  t.mock.method(client.http as any, 'getProtectedSession', async () => ({
    fetch: async () => {
      assert.equal(active++, 0, 'only one list request may be in flight');
      starts.push(Date.now());
      await new Promise(resolve => setTimeout(resolve, 20));
      active--;
      return Response.json(response([]));
    },
  }));
  try {
    assert.equal(profile.http.config.minDelayMs, 0);
    assert.equal(slower.http.config.minDelayMs, 2000);
    await Promise.all(lists.map(list => client.http.requestRaw('/api/v1/user/1/subscriber-lists', { query: { lists: list } })));
    assert.equal(starts.length, 3);
    for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 990, 'one-second spacing (10ms timer tolerance)');
  } finally {
    await Promise.all([client.close(), profile.close(), slower.close()]);
  }
});

test('Retry-After seconds and HTTP dates are honored without a 60-second cap', () => {
  const now = Date.parse('2026-08-30T12:00:00Z');
  assert.equal(retryAfterDate('7200', now)?.getTime(), now + 7_200_000);
  assert.equal(retryAfterDate('Sun, 30 Aug 2026 14:00:00 GMT', now)?.getTime(), now + 7_200_000);
  for (const value of [null, '', 'nonsense', '-1']) assert.equal(retryAfterDate(value, now), null);
});

test('429 waits stay local, do not escalate, and never read shared cooldown state', async t => {
  t.mock.method(database, 'query', async () => { assert.fail('request path must not query PostgreSQL'); });
  const hooks = createTransportHooks();
  for (let i = 0; i < 8; i++) {
    const before = Date.now();
    await assert.rejects(hooks.afterResponse(new Response(null, { status: 429 })), error => {
      assert.ok(error instanceof Deferred);
      assert.equal(error.delaySource, 'fallback');
      assert.ok(error.until.getTime() >= before + 30_000 && error.until.getTime() <= Date.now() + 31_000);
      return true;
    });
    await hooks.beforeRequest();
    await hooks.afterResponse(Response.json({ ok: true }));
  }
});

test('configured profile concurrency is real and Discovery has an independent request slot', { timeout: 3000 }, async () => {
  const profile = createQueueClient('profile', { PROFILE_QUEUE_LOCAL_CONCURRENCY: '4', SUBSTACK_MIN_DELAY_MS: '0' });
  const discovery = createQueueClient('discovery', { SUBSTACK_MIN_DELAY_MS: '0' });
  assert.equal(profile.http.config.concurrency, 4);
  assert.equal(discovery.http.config.concurrency, 1);
  let started = 0;
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  profile.http.config.fetchImpl = async () => {
    started++; await barrier;
    return Response.json({ id: 123, handle: 'example', name: 'Example' });
  };
  discovery.http.config.fetchImpl = async () => Response.json({ independent: true });
  const requests = Array.from({ length: 4 }, () => profile.profiles.getByHandle('example'));
  try {
    for (let i = 0; i < 100 && started < 4; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(started, 4, 'four profile requests start before any completes');
    assert.deepEqual(await discovery.http.requestRaw('/test'), { independent: true });
  } finally {
    release();
    await Promise.all(requests);
    await Promise.all([profile.close(), discovery.close()]);
  }
});

test('patched SDK exposes the final 429 before retry logic discards its header', async () => {
  let calls = 0;
  const until = new Date(Date.now() + 7_200_000);
  const client = createSubstackClient({ retries: 0, minDelayMs: 0,
    transportHooks: { beforeRequest: async () => {}, afterResponse: async response => {
      assert.equal(response.headers.get('retry-after'), '7200'); throw new Deferred(until);
    } },
    fetchImpl: async () => { calls++; return new Response(null, { status: 429, headers: { 'retry-after': '7200' } }); },
  });
  await assert.rejects(client.profiles.getByHandle('example'), error => error instanceof Deferred && error.until === until);
  assert.equal(calls, 1);
});

test('patched SDK observes protected list responses and stops calls during cooldown', async (t) => {
  let calls = 0;
  const client = createSubstackClient({ retries: 0, minDelayMs: 0,
    transportHooks: { beforeRequest: async () => {}, afterResponse: async response => {
      assert.equal(response.status, 429); throw new Deferred(new Date(Date.now() + 1000));
    } },
  });
  t.mock.method(client.http as any, 'getProtectedSession', async () => ({
    fetch: async () => { calls++; return new Response(null, { status: 429 }); },
  }));
  await assert.rejects(client.profiles.getSubscriberLists(123, [...lists]), Deferred);
  assert.equal(calls, 1);
  const blocked = createSubstackClient({ retries: 0, minDelayMs: 0,
    transportHooks: { beforeRequest: async () => { throw new Deferred(new Date()); }, afterResponse: async () => {} },
    fetchImpl: async () => { assert.fail('cooldown must prevent network requests'); },
  });
  await assert.rejects(blocked.profiles.getByHandle('example'), Deferred);
});
