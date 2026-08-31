import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { Pool } from 'pg';
import { createSubstackClient } from '@alialf/substack-api';

// Every database write and queue operation uses a disposable isolated schema.
test('PostgreSQL: Discovery handoffs, retries, retention, cooldowns, and replay', {
  skip: !process.env.PROFILE_TEST_DATABASE_URL, timeout: 60_000,
}, async t => {
  const schema = 'discovery_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: process.env.PROFILE_TEST_DATABASE_URL });
  await admin.query('CREATE SCHEMA ' + schema);
  const url = new URL(process.env.PROFILE_TEST_DATABASE_URL!);
  url.searchParams.set('options', '-c search_path=' + schema);
  process.env.DATABASE_URL = url.toString();
  process.env.QUEUE_SCHEMA = schema;
  const { database, boss, transaction } = await import('../src/database.js');
  const { initializeFeatures } = await import('../src/features/profile/index.js');
  const { enqueueProfile, profileQueueOptions } = await import('../src/features/profile/queue.js');
  const { processProfile, handleProfileJob, commitProfile } = await import('../src/features/profile/worker.js');
  const { handleDiscoveryJob, discoveredProfiles } = await import('../src/features/discovery/worker.js');
  const { lists, enqueueDiscovery } = await import('../src/features/discovery/queue.js');
  const { backfillDiscovery } = await import('../src/features/discovery/index.js');
  const { runTrackedJob, replayWork, reconcileWork, Deferred, reserveWork, releaseLegacyCooldown } = await import('../src/work.js');
  const { createTransportHooks } = await import('../src/substack.js');
  const requests: string[] = [];
  const profiles: Record<string, any> = {
    root: { id: 1, handle: 'root', name: 'Root', subscriptions: [
      { id: 1, user_id: 1, publication: { id: 30, name: 'Author', author: { id: 30, handle: 'author' } } },
    ] },
    second: { id: 2, handle: 'second', name: 'Second' },
    idonly: { id: 3, handle: 'idonly', name: 'ID only' },
    author: { id: 30, handle: 'author', name: 'Author' },
  };
  const client = createSubstackClient({ validate: 'strict', retries: 0, minDelayMs: 0, transportHooks: createTransportHooks(),
    fetchImpl: async input => {
      const path = new URL(String(input)).pathname; requests.push(path);
      if (path === '/profile/3') return new Response(null, { status: 301, headers: { location: '/@idonly' } });
      const handle = path.split('/').at(-2)!;
      return profiles[handle] ? Response.json(profiles[handle]) : Response.json({}, { status: 404 });
    } });
  const fetchProfile = (data: unknown, signal?: AbortSignal) => processProfile(data, signal, client);
  const profileRun = (job: any) => runTrackedJob('profile', job, job => handleProfileJob(job, fetchProfile));
  const discoveryRun = (job: any, people: any[] = []) => runTrackedJob('discovery', job,
    job => handleDiscoveryJob(job, async (source, list) => discoveredProfiles({
      subscriberLists: [{ id: list, groups: [{ users: people }] }],
    }, source, list)));
  const fetch = async (queue: string) => {
    const [job] = await boss.fetch(queue, { includeMetadata: true });
    assert.ok(job, 'expected pending ' + queue + ' job'); return job;
  };
  const acknowledge = async (queue: string, job: any, result: any) => {
    assert.equal(result.status, 'completed'); await boss.complete(queue, job.id, result.output);
  };
  const count = async (table: string) => Number((await database.query('SELECT count(*) FROM ' + table)).rows[0].count);
  try {
    await boss.start();
    await initializeFeatures();
    await boss.updateQueue('profile', { ...profileQueueOptions, retryDelay: 0 });
    await boss.updateQueue('discovery', { ...profileQueueOptions, retryDelay: 0 });
    let root: any;
    await t.test('profile save and Discovery enqueue roll back together', async t => {
      await enqueueProfile({ username: 'root' });
      root = await fetch('profile');
      const original = boss.send.bind(boss);
      const mock = t.mock.method(boss, 'send', async (queue: string, ...args: any[]) => {
        if (queue === 'discovery' && args[0].list === 'followers') throw Object.assign(new Error('secret database details'), { code: 'ECONNRESET' });
        return (original as any)(queue, ...args);
      });
      const result = await profileRun(root);
      assert.equal(result.status, 'failed');
      assert.equal(result.output.saved, false);
      assert.equal(await count('profiles'), 0);
      assert.equal((await database.query("SELECT count(*) FROM crawl_work WHERE queue = 'discovery'")).rows[0].count, '0');
      assert.ok(!JSON.stringify(result).includes('secret'));
      mock.mock.restore();
      await acknowledge('profile', root, await profileRun(root));
      assert.equal(await count('profiles'), 1);
      assert.deepEqual((await database.query("SELECT key FROM crawl_work WHERE queue = 'discovery' ORDER BY key")).rows.map(row => row.key),
        ['1:followers', '1:following', '1:subscribers']);
      assert.equal((await database.query("SELECT count(*) FROM " + schema + ".job WHERE name = 'discovery'")).rows[0].count, '3');
      assert.equal((await profileRun(root)).output.skipped, true, 'crash after commit cannot fetch again');
      assert.equal(await backfillDiscovery(), 0, 'backfill does not duplicate existing Discovery');
    });

    await t.test('Discovery child reservations/enqueues roll back together and retry without duplicates', async t => {
      const job = await fetch('discovery');
      const original = boss.send.bind(boss);
      const mock = t.mock.method(boss, 'send', async (queue: string, data: any, options: any) => {
        if (data.profileId === 3) throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
        return original(queue, data, options);
      });
      const people = [{ id: 1, handle: 'root' }, { id: 2, handle: 'second' }, { id: 3 }, { id: 2, handle: 'second' }];
      const failed = await discoveryRun(job, people);
      assert.equal(failed.status, 'failed');
      assert.equal((await database.query("SELECT count(*) FROM crawl_work WHERE queue = 'profile' AND key IN ('2','3')")).rows[0].count, '0');
      assert.equal((await database.query("SELECT count(*) FROM " + schema + ".job WHERE name = 'profile' AND data->>'profileId' = '2'")).rows[0].count, '0');
      mock.mock.restore();
      await acknowledge('discovery', job, await discoveryRun(job, people));
      assert.equal((await discoveryRun(job, people)).output.skipped, true);
      assert.equal(await enqueueProfile({ profileId: 2, username: 'renamed' }), null);
      assert.equal(await enqueueProfile({ profileId: 3 }), null);
    });

    await t.test('recursive profiles and subscription authors terminate cycles, including ID-only profiles', async () => {
      for (let i = 0; i < 3; i++) {
        const job = await fetch('profile');
        await acknowledge('profile', job, await profileRun(job));
      }
      assert.equal(await count('profiles'), 4);
      for (let i = 0; i < 11; i++) {
        const job = await fetch('discovery');
        await acknowledge('discovery', job, await discoveryRun(job, [{ id: 1, handle: 'root' }, { id: 2, handle: 'second' }]));
      }
      assert.equal((await boss.fetch('profile')).length, 0);
      assert.equal((await boss.fetch('discovery')).length, 0);
      assert.equal(requests.filter(path => path.includes('/second/')).length, 1);
      assert.ok(requests.includes('/profile/3'));
      const before = (await database.query("SELECT created_at FROM profiles WHERE profile_id = 1")).rows[0].created_at;
      profiles.root.name = 'Updated';
      assert.equal(await enqueueProfile({ username: 'root' }), null);
      await enqueueProfile({ username: 'root', refresh: true });
      const refresh = await fetch('profile');
      await acknowledge('profile', refresh, await profileRun(refresh));
      const updated = (await database.query("SELECT * FROM profiles WHERE profile_id = 1")).rows[0];
      assert.equal(updated.full_name, 'Updated');
      assert.equal(updated.created_at.toISOString(), before.toISOString());
      assert.equal((await boss.fetch('discovery')).length, 0, 'manual profile refresh does not restart Discovery');
    });

    await t.test('terminal failure survives queue deletion, deduplicates, and can be manually replayed', async () => {
      const id = (await enqueueProfile({ username: 'missing', profileId: 404 }))!;
      const job = await fetch('profile');
      const failure = await profileRun(job);
      assert.equal(failure.status, 'deadletter');
      const stored = (await database.query('SELECT * FROM crawl_work WHERE job_id = $1', [id])).rows[0];
      assert.equal(stored.state, 'failed');
      assert.equal(stored.last_error.httpStatus, 404);
      await boss.deleteJob('profile', id);
      assert.equal(await enqueueProfile({ username: 'missing', profileId: 404 }), null);
      profiles.missing = { id: 404, handle: 'missing', name: 'Recovered' };
      const replay = await replayWork('profile', '404');
      assert.notEqual(replay, id);
      const retry = await fetch('profile');
      await acknowledge('profile', retry, await profileRun(retry));
      assert.equal((await database.query("SELECT state FROM crawl_work WHERE queue = 'profile' AND key = '404'")).rows[0].state, 'completed');
      for (const list of lists) {
        const discovery = await fetch('discovery');
        await acknowledge('discovery', discovery, await discoveryRun(discovery));
      }
    });

    await t.test('429 delays only its job, preserves Retry-After across restart, and old global waits can be released safely', async () => {
      await enqueueProfile({ username: 'limited' });
      const job = await fetch('profile');
      let calls = 0;
      const limited = createSubstackClient({ validate: 'strict', retries: 0, minDelayMs: 0,
        transportHooks: createTransportHooks(),
        fetchImpl: async () => { calls++; return new Response(null, { status: 429, headers: { 'retry-after': '7200' } }); } });
      const run = (job: any) => handleProfileJob(job, (data, signal) => processProfile(data, signal, limited));
      const result = await runTrackedJob('profile', { ...job, retryCount: 1 }, run);
      assert.equal(result.output.deferred, true);
      assert.equal(calls, 1);
      const stored = (await database.query("SELECT * FROM crawl_work WHERE data->>'username' = 'limited'")).rows[0];
      assert.equal(stored.state, 'pending');
      assert.equal(stored.last_error.httpStatus, 429);
      assert.notEqual(stored.job_id, job.id);
      const queued = await boss.getJobById('profile', stored.job_id);
      assert.ok(queued!.startAfter.getTime() > Date.now() + 7_100_000);
      assert.equal(queued!.retryLimit, 1);
      assert.equal((await runTrackedJob('profile', job, run)).output.skipped, true, 'old delivery cannot revive deferred work');
      await acknowledge('profile', job, result);
      const restarted = createSubstackClient({ retries: 0, minDelayMs: 0, transportHooks: createTransportHooks(),
        fetchImpl: async input => String(input).includes('subscriber-lists')
          ? Response.json({ subscriberLists: lists.map(id => ({ id, name: id, groups: [] })) })
          : Response.json(profiles.root) });
      await database.query("UPDATE crawl_control SET blocked_until = NOW() + INTERVAL '1 day', rate_limit_count = 8 WHERE id");
      assert.equal((await restarted.profiles.getByHandle('root')).id, 1, 'other profile requests continue despite old global deadline');
      assert.equal((await restarted.profiles.getSubscriberLists(1, [...lists])).subscriberLists.length, 3, 'Discovery continues too');

      const legacyId = (await transaction(tx => reserveWork(tx, 'profile', 'legacy-wait', { username: 'legacy' })))!;
      await database.query('UPDATE ' + schema + ".job SET start_after = NOW() + INTERVAL '1 day' WHERE id = $1", [legacyId]);
      await database.query("UPDATE crawl_work SET output = $2 WHERE job_id = $1",
        [legacyId, JSON.stringify({ code: 'RATE_LIMITED' })]);
      const ordinaryId = (await transaction(tx => reserveWork(tx, 'profile', 'ordinary-wait', { username: 'ordinary' })))!;
      await database.query('UPDATE ' + schema + ".job SET start_after = NOW() + INTERVAL '1 day' WHERE id = $1", [ordinaryId]);
      assert.equal(await releaseLegacyCooldown(), 1);
      assert.equal(await releaseLegacyCooldown(), 0, 'upgrade cleanup is idempotent');
      assert.ok((await boss.getJobById('profile', legacyId))!.startAfter.getTime() <= Date.now());
      assert.equal((await boss.getJobById('profile', stored.job_id))!.startAfter.getTime(), queued!.startAfter.getTime(), 'new explicit Retry-After remains intact');
      assert.ok((await boss.getJobById('profile', ordinaryId))!.startAfter.getTime() > Date.now() + 80_000_000);
      for (const id of [legacyId, ordinaryId]) await boss.deleteJob('profile', id);
      await restarted.close();
      await boss.deleteJob('profile', stored.job_id);
      await reconcileWork();
      assert.equal((await database.query('SELECT state FROM crawl_work WHERE job_id = $1', [stored.job_id])).rows[0].state, 'failed');
    });

    await t.test('a list 429 retries only that list and preserves its siblings across queue retention', async () => {
      assert.equal(await transaction(tx => enqueueDiscovery(tx, 700)), 3);
      const jobs = await boss.fetch<{ profileId: number; list: string }>('discovery', { batchSize: 3, includeMetadata: true });
      assert.equal(jobs.length, 3);
      const requested: string[] = [];
      const run = (job: any, limited = false) => runTrackedJob('discovery', job,
        job => handleDiscoveryJob(job, async (_id, list) => {
          requested.push(list);
          if (limited) throw new Deferred(new Date(Date.now() + 7_200_000), 'RATE_LIMITED', 'retry-after');
          return [];
        }));
      for (const list of lists) {
        const job = jobs.find(job => job.data.list === list)!;
        await acknowledge('discovery', job, await run(job, list === 'followers'));
      }
      const rows = (await database.query("SELECT key, state, job_id FROM crawl_work WHERE queue = 'discovery' AND data->>'profileId' = '700' ORDER BY key")).rows;
      assert.deepEqual(rows.map(row => [row.key, row.state]), [
        ['700:followers', 'pending'], ['700:following', 'completed'], ['700:subscribers', 'completed'],
      ]);
      const deferred = await boss.getJobById('discovery', rows[0].job_id);
      assert.ok(deferred!.startAfter.getTime() > Date.now() + 7_100_000);
      assert.equal((await boss.fetch('discovery')).length, 0, 'the failed list waits for Retry-After');
      for (const job of jobs) await boss.deleteJob('discovery', job.id);
      assert.equal(await transaction(tx => enqueueDiscovery(tx, 700)), 0, 'completed siblings remain deduplicated after retention');
      await database.query('UPDATE ' + schema + '.job SET start_after = NOW() WHERE id = $1', [deferred!.id]);
      const retry = await fetch('discovery');
      await acknowledge('discovery', retry, await run(retry));
      assert.deepEqual(requested, ['subscribers', 'followers', 'following', 'followers']);
      assert.equal((await boss.fetch('discovery')).length, 0);
    });

    await t.test('legacy jobs split atomically without fetching; completed legacy work stays completed', async t => {
      await transaction(tx => reserveWork(tx, 'discovery', '701', { profileId: 701 }));
      const legacy = await fetch('discovery');
      assert.equal(await transaction(tx => enqueueDiscovery(tx, 701)), 0, 'refresh/backfill cannot bypass a pending legacy job');
      const run = (job: any) => runTrackedJob('discovery', job, job => handleDiscoveryJob(job,
        async () => { assert.fail('legacy delivery must split without fetching'); }));
      const original = boss.send.bind(boss);
      const mock = t.mock.method(boss, 'send', async (queue: string, data: any, options: any) => {
        if (data.list === 'followers') throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
        return original(queue, data, options);
      });
      assert.equal((await run(legacy)).status, 'failed');
      assert.equal((await database.query("SELECT count(*) FROM crawl_work WHERE key LIKE '701:%'")).rows[0].count, '0');
      assert.equal((await boss.fetch('discovery')).length, 0, 'partial split rolls back queue inserts too');
      mock.mock.restore();
      const split = await run(legacy);
      assert.equal(split.output.queued, 3);
      await acknowledge('discovery', legacy, split);
      assert.equal((await run(legacy)).output.skipped, true);
      for (const list of lists) {
        const job = await fetch('discovery');
        await acknowledge('discovery', job, await discoveryRun(job));
      }
      await transaction(tx => reserveWork(tx, 'discovery', '702', { profileId: 702 }));
      const completed = await fetch('discovery');
      await database.query("UPDATE crawl_work SET state = 'completed' WHERE job_id = $1", [completed.id]);
      await boss.complete('discovery', completed.id);
      assert.equal(await transaction(tx => enqueueDiscovery(tx, 702)), 0, 'old completed combined fetches are not crawled again');
      assert.equal((await boss.fetch('discovery')).length, 0);
      await replayWork('discovery', '702');
      const replay = await fetch('discovery');
      assert.equal((await run(replay)).output.queued, 3, 'explicit legacy replay splits into list jobs');
      await boss.complete('discovery', replay.id);
      for (const list of lists) {
        const job = await fetch('discovery');
        await acknowledge('discovery', job, await discoveryRun(job));
      }
    });

    await t.test('pause preserves jobs and backfill is idempotent', async () => {
      await database.query("INSERT INTO profiles (profile_id, username, payload) VALUES (703, 'backfill', '{}')");
      assert.equal(await backfillDiscovery(), 3, 'backfill counts newly queued list jobs');
      assert.equal(await backfillDiscovery(), 0);
      for (const list of lists) {
        const job = await fetch('discovery');
        await acknowledge('discovery', job, await discoveryRun(job));
      }
      await database.query('UPDATE crawl_control SET discovery_paused = TRUE WHERE id');
      await replayWork('discovery', '1:subscribers');
      const job = await fetch('discovery');
      const paused = await runTrackedJob('discovery', job, job => handleDiscoveryJob(job, async () => { assert.fail('paused'); }));
      assert.equal(paused.output.code, 'DISCOVERY_PAUSED');
      await acknowledge('discovery', job, paused);
      await database.query('UPDATE crawl_control SET discovery_paused = FALSE WHERE id');
      assert.equal(await backfillDiscovery(), 0);
    });

    await t.test('cancellation before commit rolls back and stale replay generations cannot write', async () => {
      await enqueueProfile({ username: 'cancelled' });
      const job = await fetch('profile');
      const profile = await fetchProfile({ username: 'root' });
      const controller = new AbortController();
      const { beginWork } = await import('../src/work.js');
      await beginWork('profile', job);
      controller.abort();
      await assert.rejects(commitProfile(profile, { ...job, signal: controller.signal }));
      assert.equal((await database.query('SELECT state FROM crawl_work WHERE job_id = $1', [job.id])).rows[0].state, 'pending');
      await boss.deleteJob('profile', job.id);
      await reconcileWork();
      const work = (await database.query('SELECT * FROM crawl_work WHERE job_id = $1', [job.id])).rows[0];
      await replayWork('profile', work.key);
      assert.equal(await commitProfile(profile, job), false);
      const replay = await fetch('profile');
      await boss.deleteJob('profile', replay.id);
      await reconcileWork();
    });

    await t.test('real pg-boss retries recover; permanent errors and exhaustion remain durable', async () => {
      let calls = 0;
      const transient = createSubstackClient({ retries: 0, minDelayMs: 0, validate: 'strict',
        fetchImpl: async input => {
          if (String(input).includes('/permanent/')) return Response.json({}, { status: 403 });
          if (String(input).includes('/exhausted/')) return Response.json({}, { status: 503 });
          if (++calls === 1) return Response.json({}, { status: 503 });
          return Response.json({ id: 999, handle: 'transient', name: 'Recovered' });
        } });
      await boss.work('profile', { batchSize: 1, includeMetadata: true, perJobResults: true, pollingIntervalSeconds: 0.5 }, async jobs => {
        const results = [];
        for (const job of jobs) results.push(await runTrackedJob('profile', job,
          job => handleProfileJob(job, (data, signal) => processProfile(data, signal, transient))));
        return results;
      });
      const ids = await Promise.all(['transient', 'permanent', 'exhausted'].map(username => enqueueProfile({ username })));
      for (let i = 0; i < 100; i++) {
        const jobs = await Promise.all(ids.map(id => boss.getJobById('profile', id!)));
        if (jobs.every(job => ['completed', 'failed'].includes(job!.state))) break;
        await setTimeout(100);
      }
      const jobs = await Promise.all(ids.map(id => boss.getJobById('profile', id!)));
      assert.equal(jobs[0]!.state, 'completed');
      assert.equal(jobs[0]!.retryCount, 1);
      assert.equal(jobs[0]!.deleteAfterSeconds, 30 * 24 * 60 * 60);
      assert.equal(jobs[1]!.state, 'failed');
      assert.equal(jobs[1]!.retryCount, 0);
      assert.equal(jobs[2]!.state, 'failed');
      assert.equal(jobs[2]!.retryCount, 2);
      assert.equal((await database.query('SELECT state FROM crawl_work WHERE job_id = $1', [ids[2]])).rows[0].state, 'failed');
    });
  } finally {
    await boss.stop();
    await client.close();
    await database.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  }
});
