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
}, async () => {
  const schema = `profile_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: process.env.PROFILE_TEST_DATABASE_URL });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(process.env.PROFILE_TEST_DATABASE_URL!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  process.env.DATABASE_URL = url.toString();
  const { database } = await import('../src/database.js');
  const { profileSchema } = await import('../src/features/profile/db.js');
  const { profileQueueOptions } = await import('../src/features/profile/queue.js');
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
    async function settled(id: string) {
      for (let i = 0; i < 100; i++) {
        const job = await boss.getJobById(queue, id);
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
  } finally {
    await boss.stop();
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
