import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cachedSample, queueStatus, quoteQueueSchema } from '../api/queue-health.js';
import { createApp } from '../api/app.js';
import type { QueueHealthResponse } from '../api/contracts.js';
import { pollQueueHealth } from '../frontend/src/queue-health-polling.js';

test('queue status distinguishes idle, scheduled, paused, processing, stale, and observed stalls', () => {
  const now = Date.now();
  const queue = { capturedAt: new Date(now).toISOString(), counts: { ready: 0, active: 0, deferred: 0, failed: 50 } };
  assert.equal(queueStatus(queue, false, now), 'idle', 'retained failures are not a live incident');
  assert.equal(queueStatus({ ...queue, counts: null }, false, now), 'unavailable');
  assert.equal(queueStatus({ ...queue, capturedAt: null }, false, now), 'stale');
  assert.equal(queueStatus(queue, true, now + 31_000), 'stale', 'pause cannot hide stale data');
  assert.equal(queueStatus(queue, false, now - 10_000), 'stale', 'clock skew must not look healthy');
  queue.counts.deferred = 10;
  assert.equal(queueStatus(queue, false, now), 'scheduled');
  queue.counts.ready = 2;
  assert.equal(queueStatus(queue, false, now), 'waiting');
  assert.equal(queueStatus(queue, false, now, now - 119_000), 'waiting');
  assert.equal(queueStatus(queue, false, now, now - 120_000), 'possibly-stalled');
  assert.equal(queueStatus({ ...queue, lastCompletedAt: new Date(now - 1000).toISOString() }, false, now, now - 120_000), 'progress-observed', 'short jobs can complete between samples with zero observed active jobs');
  assert.equal(queueStatus(queue, true, now, now - 120_000), 'paused');
  queue.counts.active = 1;
  assert.equal(queueStatus(queue, false, now, now - 120_000), 'processing');
});

test('schema identifiers are validated and quoted, never interpolated unchecked', () => {
  assert.equal(quoteQueueSchema('Queue_1'), '"Queue_1"');
  for (const value of ['', 'public.job', 'a"; DROP TABLE profiles; --', 'a'.repeat(64)]) assert.throws(() => quoteQueueSchema(value));
});

test('samples coalesce simultaneous readers, expire from collection start, and retry errors', async () => {
  let clock = 0;
  let calls = 0;
  let finish: (value: number) => void = () => {};
  const read = cachedSample(() => { calls++; return new Promise<number>(resolve => { finish = resolve; }); }, 5_000, () => clock);
  const first = read();
  const second = read();
  assert.equal(calls, 1);
  clock = 4_000;
  finish(12);
  assert.deepEqual(await Promise.all([first, second]), [12, 12]);
  assert.equal(await read(), 12);
  clock = 5_001;
  const next = read();
  assert.equal(calls, 2);
  finish(13);
  assert.equal(await next, 13);
  let fail = true;
  const recovery = cachedSample(async () => { if (fail) throw new Error('offline'); return 1; }, 5_000);
  await assert.rejects(recovery());
  fail = false;
  assert.equal(await recovery(), 1);
});

test('queue API accepts only reads, exposes no parameters, and redacts failures', async () => {
  let fail = false;
  let calls = 0;
  const response = { observedAt: new Date().toISOString(), queues: [] } as unknown as QueueHealthResponse;
  const app = createApp({ listProfiles: async () => ({ profiles: [], page: 1, pageSize: 10, total: 0, totalPages: 0 }), queueHealth: async () => {
    calls++; if (fail) throw new Error('postgres://secret / private payload / SELECT'); return response;
  } });
  try {
    const result = await app.inject('/api/queue-health');
    assert.equal(result.statusCode, 200);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.deepEqual(result.json(), response);
    assert.equal((await app.inject('/api/queue-health?schema=public')).statusCode, 400);
    for (const method of ['POST', 'DELETE', 'PATCH'] as const) assert.equal((await app.inject({ method, url: '/api/queue-health' })).statusCode, 404);
    assert.equal(calls, 1);
    fail = true;
    const error = await app.inject('/api/queue-health');
    assert.equal(error.statusCode, 503);
    assert.equal(error.headers['cache-control'], 'no-store');
    assert.ok(!/secret|payload|SELECT/.test(error.body));
  } finally { await app.close(); }
});

class Visibility extends EventTarget {
  visibilityState: DocumentVisibilityState = 'visible';
  change(value: DocumentVisibilityState) { this.visibilityState = value; this.dispatchEvent(new Event('visibilitychange')); }
}
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test('browser polling preserves samples on errors, backs off, resumes, and stops when hidden/unmounted', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const visibility = new Visibility();
  let calls = 0; let errors = 0; let fail = false;
  const samples: QueueHealthResponse[] = [];
  const request = (async () => { calls++; return new Response(fail ? '' : '{"queues":[]}', { status: fail ? 503 : 200 }); }) as typeof fetch;
  const stop = pollQueueHealth(sample => samples.push(sample), () => { errors++; }, visibility, request);
  try {
    await flush();
    assert.equal(calls, 1);
    t.mock.timers.tick(5_000); await flush();
    assert.equal(calls, 2);
    fail = true;
    t.mock.timers.tick(5_000); await flush();
    assert.equal(errors, 1);
    assert.equal(samples.length, 2, 'a failed request does not erase the last successful sample');
    t.mock.timers.tick(29_999); await flush();
    assert.equal(calls, 3);
    fail = false;
    t.mock.timers.tick(1); await flush();
    assert.equal(calls, 4);
    visibility.change('hidden');
    t.mock.timers.tick(60_000); await flush();
    assert.equal(calls, 4);
    visibility.change('visible'); await flush();
    assert.equal(calls, 5, 'returning to the page reads immediately');
    stop();
    t.mock.timers.tick(60_000); await flush();
    visibility.change('visible'); await flush();
    assert.equal(calls, 5);
  } finally { stop(); }
});

test('slow polling does not overlap; unmount aborts the outstanding request', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const visibility = new Visibility();
  let calls = 0; let aborted = false;
  const request = ((_url, options) => {
    calls++;
    return new Promise<Response>((_resolve, reject) => options?.signal?.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }));
  }) as typeof fetch;
  const stop = pollQueueHealth(() => assert.fail('unmounted sample'), () => assert.fail('unmounted error'), visibility, request);
  visibility.change('hidden'); visibility.change('visible');
  t.mock.timers.tick(5_000); await flush();
  assert.equal(calls, 1);
  stop(); await flush();
  assert.equal(aborted, true);
});

test('a hung browser request times out and can recover on the next retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0; let errors = 0; let samples = 0;
  const request = ((_url, options) => {
    calls++;
    if (calls > 1) return Promise.resolve(new Response('{"queues":[]}'));
    return new Promise<Response>((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('timeout'))));
  }) as typeof fetch;
  const stop = pollQueueHealth(() => { samples++; }, () => { errors++; }, new Visibility(), request);
  try {
    t.mock.timers.tick(15_000); await flush();
    assert.equal(errors, 1);
    t.mock.timers.tick(30_000); await flush();
    assert.equal(calls, 2);
    assert.equal(samples, 1);
  } finally { stop(); }
});
