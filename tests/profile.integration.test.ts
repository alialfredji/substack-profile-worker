import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { Pool } from 'pg';
import { PgBoss } from 'pg-boss';
import { createSubstackClient } from '@alialf/substack-api';

// Opt in with a disposable/local PostgreSQL URL. All writes use an isolated schema.
test('PostgreSQL: upsert, terminal failure, retry recovery, and retention', {
  skip: !process.env.PROFILE_TEST_DATABASE_URL,
  timeout: 30_000,
}, async (t) => {
  const schema = `profile_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: process.env.PROFILE_TEST_DATABASE_URL });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(process.env.PROFILE_TEST_DATABASE_URL!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  process.env.DATABASE_URL = url.toString();
  const { database, boss: appBoss } = await import('../src/database.js');
  const { profileSchema } = await import('../src/features/profile/db.js');
  const { enqueueProfile, profileQueueOptions } = await import('../src/features/profile/queue.js');
  const { processProfile, handleProfileJob, saveProfile } = await import('../src/features/profile/worker.js');
  const boss = new PgBoss({ connectionString: url.toString(), schema });
  const queue = 'profile-test';
  let failedOnce = false;
  let fullName = 'First version';
  const client = createSubstackClient({ validate: 'strict', retries: 0, minDelayMs: 0,
    fetchImpl: async (input) => String(input).includes('/missing/')
      ? Response.json({}, { status: 404 })
      : Response.json({ id: 123, handle: 'example', name: fullName, subscriberCountNumber: 17 }) });
  try {
    await database.query(profileSchema);
    await boss.start();
    await boss.createQueue(queue, { ...profileQueueOptions, retryDelay: 0 });
    await boss.work(queue, { batchSize: 1, includeMetadata: true, perJobResults: true,
      pollingIntervalSeconds: 0.5 }, async jobs => {
      const results = [];
      for (const job of jobs) {
        results.push(await handleProfileJob(job,
          (data, signal) => processProfile(data, signal, client),
          async profile => {
            if (!failedOnce) {
              failedOnce = true;
              throw Object.assign(new Error('simulated dropped connection'), { code: 'ECONNRESET' });
            }
            await saveProfile(profile);
          }));
      }
      return results;
    });
    async function settled(id: string, queueName = queue) {
      for (let i = 0; i < 100; i++) {
        const job = await boss.getJobById(queueName, id);
        if (job && ['completed', 'failed'].includes(job.state)) return job;
        await setTimeout(100);
      }
      assert.fail('Job did not settle');
    }
    const first = await settled((await boss.send(queue, { username: 'example' }))!);
    assert.equal(first.state, 'completed');
    assert.equal(first.retryCount, 1);
    assert.equal(first.deleteAfterSeconds, 30 * 24 * 60 * 60);
    assert.equal((first.output as { saved: boolean }).saved, true);
    const initial = (await database.query('SELECT * FROM profiles')).rows[0];
    assert.equal(initial.full_name, 'First version');

    fullName = 'Updated version';
    const second = await settled((await boss.send(queue, { profileUrl: '@example' }))!);
    assert.equal(second.state, 'completed');
    const rows = (await database.query('SELECT * FROM profiles')).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].full_name, 'Updated version');
    assert.equal(rows[0].payload.name, 'Updated version');
    assert.equal(rows[0].created_at.toISOString(), initial.created_at.toISOString());
    assert.ok(rows[0].updated_at > initial.updated_at);

    for (const [data, code] of [[{ username: 'missing' }, 'HTTP_404'], [{ username: null }, 'INVALID_USERNAME']] as const) {
      const failure = await settled((await boss.send(queue, data))!);
      assert.equal(failure.state, 'failed');
      assert.equal(failure.retryCount, 0);
      assert.equal((failure.output as { code: string }).code, code);
      assert.equal((failure.output as { willRetry: boolean }).willRetry, false);
    }
    assert.equal((await database.query('SELECT count(*) FROM profiles')).rows[0].count, '1');

    await t.test('subscription cycles, job ID deduplication, partial enqueue retry, and manual refresh', async (t) => {
      const discoveryQueue = 'profile-discovery-test';
      // Exercise updating an existing queue, as production startup does.
      await boss.createQueue(discoveryQueue);
      await boss.updateQueue(discoveryQueue, { ...profileQueueOptions, retryDelay: 0 });
      const childIds = new Map<number, string>();
      let enqueueFailed = false;
      t.mock.method(appBoss, 'send', async (_name: string, data: { username: string; profileId?: number }, options: object) => {
        if (data.profileId === 20 && !enqueueFailed) {
          enqueueFailed = true;
          throw Object.assign(new Error('simulated queue connection failure'), { code: 'ECONNRESET' });
        }
        const id = await boss.send(discoveryQueue, data, options);
        if (id && data.profileId) childIds.set(data.profileId, id);
        return id;
      });
      const subscription = (id: number, handle: string) => ({ id, user_id: 123,
        publication: { id, name: handle, author: { id, handle } } });
      const profiles = {
        example: { id: 123, handle: 'example', name: 'Example', subscriptions: [
          subscription(10, 'first'), subscription(20, 'second'), subscription(10, 'first'), subscription(123, 'example'),
        ] },
        first: { id: 10, handle: 'first', name: 'First', subscriptions: [subscription(123, 'example'), subscription(20, 'second')] },
        second: { id: 20, handle: 'second', name: 'Second', subscriptions: [subscription(123, 'example')] },
      };
      const requests: string[] = [];
      const client = createSubstackClient({ validate: 'strict', retries: 0, minDelayMs: 0,
        fetchImpl: async (input) => {
          const handle = new URL(String(input)).pathname.split('/').at(-2)!;
          requests.push(handle);
          assert.ok(handle in profiles, `unexpected profile request: ${handle}`);
          return Response.json(profiles[handle as keyof typeof profiles]);
        } });
      const process = (data: unknown, signal?: AbortSignal) => processProfile(data, signal, client);

      const rootId = (await enqueueProfile({ username: 'example', profileId: 123 }))!;
      assert.ok(rootId);
      assert.equal(await enqueueProfile({ username: '@Example', profileId: 123 }), null, 'deduplicate queued discovery jobs');
      const [active] = await boss.fetch(discoveryQueue, { includeMetadata: true });
      assert.ok(active);
      assert.equal(await enqueueProfile({ username: 'example', profileId: 123 }), null, 'deduplicate active discovery jobs');
      const interrupted = await handleProfileJob(active, process);
      assert.equal(interrupted.status, 'failed');
      assert.equal(interrupted.output.stage, 'enqueue');
      assert.equal(interrupted.output.saved, true);
      assert.ok(childIds.has(10), 'first author was queued before interruption');
      assert.equal(childIds.has(20), false, 'second author was not queued yet');
      assert.equal(await enqueueProfile({ username: 'renamed-first', profileId: 10 }), null,
        'author ID deduplicates even when the handle differs');
      await boss.fail(discoveryQueue, rootId, interrupted.output);

      await boss.work(discoveryQueue, { batchSize: 1, includeMetadata: true, perJobResults: true,
        pollingIntervalSeconds: 0.5 }, async jobs => {
        const results = [];
        for (const job of jobs) results.push(await handleProfileJob(job, process));
        return results;
      });
      const recovered = await settled(rootId, discoveryQueue);
      assert.equal(recovered.state, 'completed');
      assert.equal(recovered.retryCount, 1);
      assert.equal((await settled(childIds.get(10)!, discoveryQueue)).state, 'completed');
      assert.equal((await settled(childIds.get(20)!, discoveryQueue)).state, 'completed');
      assert.equal(requests.filter(handle => handle === 'first').length, 1);
      assert.equal(requests.filter(handle => handle === 'second').length, 1);
      assert.equal((await database.query('SELECT count(*) FROM profiles')).rows[0].count, '3');

      const refreshed = await settled((await enqueueProfile({ username: 'example' }))!, discoveryQueue);
      assert.equal(refreshed.state, 'completed');
      const jobs = await admin.query(`SELECT data FROM ${schema}.job WHERE name = $1`, [discoveryQueue]);
      assert.equal(jobs.rows.length, 4, 'only two root jobs and two authors; no cycle or retry duplicates');
    });
  } finally {
    await boss.stop();
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
