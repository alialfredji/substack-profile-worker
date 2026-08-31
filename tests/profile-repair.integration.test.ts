import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';

test('PostgreSQL: canonical profile work and atomic offline repair', {
  skip: !process.env.PROFILE_TEST_DATABASE_URL, timeout: 90_000,
}, async t => {
  // Nondefault schema keeps all mutations isolated and exercises schema qualification.
  const schema = 'repair_test_' + randomUUID().replaceAll('-', '');
  const quoted = '"' + schema + '"';
  const admin = new Pool({ connectionString: process.env.PROFILE_TEST_DATABASE_URL });
  await admin.query('CREATE SCHEMA ' + quoted);
  const url = new URL(process.env.PROFILE_TEST_DATABASE_URL!);
  url.searchParams.set('options', '-c search_path=' + quoted);
  process.env.DATABASE_URL = url.toString();
  process.env.QUEUE_SCHEMA = schema;
  const { database, boss, transaction } = await import('../src/database.js');
  const { initializeFeatures } = await import('../src/features/profile/index.js');
  const { enqueueProfile } = await import('../src/features/profile/queue.js');
  const { handleProfileJob, commitProfile } = await import('../src/features/profile/worker.js');
  const { reserveWork, runTrackedJob, replayWork, reconcileWork, Deferred } = await import('../src/work.js');
  const { applyProfileRepair, inspectProfileRepair, repairBlockers, repairRemaining } = await import('../src/features/profile/repair.js');
  const profile = (id: number, username = 'person' + id) => ({ profileId: id, username, fullName: username,
    subscriberCount: null, description: null, payload: { id, handle: username, name: username } });
  const reserve = (key: string, id: number) => transaction(tx => reserveWork(tx, 'profile', key, { profileId: id }));
  const save = (id: number, subscriptions?: unknown[]) => database.query(`INSERT INTO profiles(profile_id,username,payload)
    VALUES($1,$2,$3)`, [id, 'person' + id, JSON.stringify({ ...profile(id).payload, ...(subscriptions ? { subscriptions } : {}) })]);
  const reset = async () => {
    await boss.stop();
    await database.query(`TRUNCATE ${quoted}.job, profiles, crawl_work CASCADE`);
    await boss.start();
  };
  const snapshot = async () => (await database.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(w) ORDER BY key) FROM crawl_work w) AS work,
    (SELECT jsonb_agg(to_jsonb(j) ORDER BY id) FROM ${quoted}.job j) AS jobs,
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY profile_id) FROM profiles p) AS profiles`)).rows[0];
  const repair = async () => {
    const client = await database.connect();
    try { return await applyProfileRepair(client, schema); } finally { client.release(); }
  };
  try {
    await boss.start();
    await initializeFeatures();

    await t.test('legacy and numeric deliveries share one identity, including concurrent execution', async () => {
      const legacy = await reserve('job:legacy', 1);
      const numeric = await enqueueProfile({ profileId: 1 });
      const jobs = await boss.fetch('profile', { batchSize: 2, includeMetadata: true });
      let calls = 0;
      const results = await Promise.all(jobs.map(job => runTrackedJob('profile', job,
        job => handleProfileJob(job, async () => { calls++; return profile(1); }))));
      assert.equal(calls, 1);
      for (const result of results) await boss.complete('profile', result.id, result.output);
      const work = (await database.query("SELECT key,state,job_id FROM crawl_work WHERE queue='profile' ORDER BY key")).rows;
      assert.deepEqual(work.map(w => [w.key, w.state]), [['1', 'completed'], ['job:legacy', 'superseded']]);
      assert.equal(work[0].job_id, numeric);
      assert.equal(work[1].job_id, legacy);
      await assert.rejects(replayWork('profile', 'job:legacy'), /superseded/);
      await boss.deleteJob('profile', jobs.map(j => j.id));
      assert.equal(await enqueueProfile({ profileId: 1 }), null);
      assert.equal(await enqueueProfile({ username: '@Person1' }), null);
      await assert.rejects(replayWork('profile', '1'), /refresh/);
    });

    await t.test('mutual subscription handoffs do not lock each other out', async () => {
      await reset();
      await enqueueProfile({ profileId: 101 });
      await enqueueProfile({ profileId: 102 });
      const jobs = await boss.fetch('profile', { batchSize: 2, includeMetadata: true });
      let ready = 0;
      let release!: () => void;
      const together = new Promise<void>(resolve => { release = resolve; });
      const results = await Promise.all(jobs.map(job => runTrackedJob('profile', job,
        job => handleProfileJob(job, async (data: any) => {
          if (++ready === 2) release();
          await together;
          const p = profile(data.profileId);
          return { ...p, payload: { ...p.payload, subscriptions: [{ publication: { author: { id: data.profileId === 101 ? 102 : 101 } } }] } } as any;
        }))));
      assert.ok(results.every(r => r.status === 'completed' && r.output.saved), 'both handoffs commit without deadlock retries');
      assert.equal((await database.query('SELECT count(*) FROM profiles')).rows[0].count, '2');
    });

    await t.test('saved automatic jobs skip HTTP and child handoffs; refresh is explicit and coalesced', async () => {
      await reset();
      await save(2);
      await reserve('2', 2);
      const [job] = await boss.fetch('profile', { includeMetadata: true });
      const before = (await database.query('SELECT * FROM profiles')).rows;
      const result = await runTrackedJob('profile', job!, job => handleProfileJob(job, async () => assert.fail('no HTTP for saved profiles')));
      assert.equal(result.output.reason, 'already_saved');
      await boss.complete('profile', job!.id, result.output);
      assert.deepEqual((await database.query('SELECT * FROM profiles')).rows, before);
      assert.equal((await database.query("SELECT count(*) FROM crawl_work WHERE queue='discovery'")).rows[0].count, '0');
      const id = await enqueueProfile({ username: 'person2', refresh: true });
      assert.ok(id);
      assert.equal(await enqueueProfile({ username: 'person2', refresh: true }), null);
      const [refresh] = await boss.fetch('profile', { includeMetadata: true });
      const refreshed = await runTrackedJob('profile', refresh!, job => handleProfileJob(job, async () => ({ ...profile(2), fullName: 'Refreshed' })));
      assert.equal(refreshed.output.saved, true);
      await boss.complete('profile', refresh!.id);
      assert.equal((await database.query('SELECT full_name FROM profiles')).rows[0].full_name, 'Refreshed');
      const stale = await runTrackedJob('profile', job!, async () => assert.fail('old generation cannot fetch'));
      assert.equal(stale.output.skipped, true);
    });

    await t.test('handle resolution cannot overwrite another numeric generation and raw legacy jobs adopt safely', async () => {
      await reset();
      await enqueueProfile({ username: 'newhandle' });
      const [handle] = await boss.fetch('profile', { includeMetadata: true });
      await enqueueProfile({ profileId: 3 });
      const result = await runTrackedJob('profile', handle!, job => handleProfileJob(job, async () => profile(3)));
      assert.equal(result.output.skipped, true);
      assert.equal((await database.query('SELECT count(*) FROM profiles')).rows[0].count, '0');
      await boss.complete('profile', handle!.id);
      await boss.send('profile', { profileId: 4 });
      const jobs = await boss.fetch('profile', { batchSize: 2, includeMetadata: true });
      for (const job of jobs) {
        const result = await runTrackedJob('profile', job, job => handleProfileJob(job,
          async (data: any) => profile(data.profileId)));
        await boss.complete('profile', job.id, result.output);
      }
      assert.deepEqual((await database.query('SELECT profile_id FROM profiles ORDER BY profile_id')).rows.map(r => r.profile_id), ['3', '4']);
      assert.equal((await database.query("SELECT state FROM crawl_work WHERE key='4'")).rows[0].state, 'completed');
    });

    await t.test('deferral keeps canonical identity and fences obsolete deliveries', async () => {
      await reset();
      await reserve('job:deferred', 8);
      const [job] = await boss.fetch('profile', { includeMetadata: true });
      const deadline = new Date(Date.now() + 3_600_000);
      const result = await runTrackedJob('profile', job!, async () => { throw new Deferred(deadline, 'RATE_LIMITED', 'retry-after'); });
      await boss.complete('profile', job!.id, result.output);
      const work = (await database.query("SELECT * FROM crawl_work WHERE key='8'")).rows[0];
      assert.notEqual(work.job_id, job!.id);
      assert.equal((await boss.getJobById('profile', work.job_id))!.startAfter.toISOString(), deadline.toISOString());
      assert.equal((await runTrackedJob('profile', job!, async () => assert.fail('stale HTTP'))).output.skipped, true);
      assert.equal(await commitProfile(profile(8), job!), false);
    });

    await t.test('repair preserves unique work, list history, retry budget, payloads; rollback and rerun are safe', async t => {
      await reset();
      await save(1, [{ publication: { author: { id: 77, handle: 'author77' } } }]);
      await save(5);
      const completed = await reserve('job:saved5', 5);
      await database.query("UPDATE crawl_work SET state='completed',output='{\"saved\":true,\"profileId\":5}' WHERE job_id=$1", [completed]);
      await database.query(`UPDATE ${quoted}.job SET state='completed' WHERE id=$1`, [completed]);
      await boss.send('profile', { profileId: 1 });
      await reserve('1', 1);
      const legacy = await reserve('job:duplicate2', 2);
      const keeper = await enqueueProfile({ profileId: 2 });
      const future = new Date(Date.now() + 3_600_000);
      await database.query(`UPDATE ${quoted}.job SET start_after=$2,retry_limit=1,retry_count=1 WHERE id=$1`, [legacy, future]);
      await database.query(`UPDATE crawl_work SET last_error=$2 WHERE job_id=$1`, [legacy, JSON.stringify({ code: 'RATE_LIMITED', scope: 'job', deferredUntil: future.toISOString() })]);
      await boss.send('profile', { profileId: 3 });
      const failed = await reserve('job:failed4', 4);
      await database.query("UPDATE crawl_work SET state='failed',last_error='{\"code\":\"HTTP_404\"}' WHERE job_id=$1", [failed]);
      await database.query(`UPDATE ${quoted}.job SET state='failed' WHERE id=$1`, [failed]);
      for (const [list, state] of [['subscribers', 'completed'], ['followers', 'failed'], ['following', 'pending']]) {
        const id = await transaction(tx => reserveWork(tx, 'discovery', `1:${list}`, { profileId: 1, list }));
        if (state !== 'pending') {
          await database.query('UPDATE crawl_work SET state=$2 WHERE job_id=$1', [id, state]);
          await database.query(`UPDATE ${quoted}.job SET state=$2 WHERE id=$1`, [id, state]);
        }
      }
      await boss.stop();
      const original = await snapshot();
      const client = await database.connect();
      try {
        await client.query('BEGIN READ ONLY');
        const report = await inspectProfileRepair(client, schema);
        await client.query('COMMIT');
        assert.deepEqual(repairBlockers(report), []);
        assert.equal(report.savedJobs, 2);
        assert.equal(report.extraUnsaved, 1);
        assert.deepEqual(await snapshot(), original, 'read-only audit changes nothing');
        const query = client.query.bind(client);
        const mock = t.mock.method(client, 'query', (async (...args: any[]) => {
          const result = await (query as any)(...args);
          if (typeof args[0] === 'string' && args[0].includes("SET state='cancelled'")) throw new Error('injected after cancellation');
          return result;
        }) as any);
        await assert.rejects(applyProfileRepair(client, schema), /injected/);
        mock.mock.restore();
        assert.deepEqual(await snapshot(), original, 'cancellation and work changes rolled back together');
      } finally { client.release(); }
      const result = await repair();
      assert.equal(result.canceled, 3);
      assert.equal(result.recovered?.profiles, 1);
      assert.equal(result.recovered?.jobs, 1, 'only missing author work; existing list states unchanged');
      assert.equal(repairRemaining(result.after), 0);
      assert.deepEqual(repairBlockers(result.after), []);
      assert.equal(result.after.distinctUnsaved, 3, 'IDs 2 and 3 retained, author 77 recovered');
      assert.equal((await database.query("SELECT state FROM crawl_work WHERE key='4'")).rows[0].state, 'failed');
      assert.deepEqual((await database.query(`SELECT start_after,retry_limit,retry_count FROM ${quoted}.job WHERE id=$1`, [keeper])).rows[0],
        { start_after: future, retry_limit: 0, retry_count: 0 });
      const repaired = await snapshot();
      assert.equal((await repair()).changed, false);
      assert.deepEqual(await snapshot(), repaired, 'second apply is byte-for-byte a no-op');
      await boss.start();
      await reconcileWork();
      assert.equal((await database.query("SELECT state FROM crawl_work WHERE key='job:duplicate2'")).rows[0].state, 'superseded');
      assert.equal(await enqueueProfile({ profileId: 4 }), null, 'failed IDs are still deduplicated');
    });

    await t.test('unsafe identities, active work and terminal conflicts refuse apply without mutation', async () => {
      await reset();
      await enqueueProfile({ username: 'unresolved' });
      await boss.stop();
      const before = await snapshot();
      await assert.rejects(repair(), /unresolvedJobs/);
      assert.deepEqual(await snapshot(), before);
      await reset();
      await enqueueProfile({ profileId: 90 });
      await boss.fetch('profile');
      // Keep pg-boss running here so stop() cannot dispose the active fixture.
      await assert.rejects(repair(), /activeJobs/);
      await reset();
      const failed = await reserve('job:failed91', 91);
      await database.query("UPDATE crawl_work SET state='failed' WHERE job_id=$1", [failed]);
      await database.query(`UPDATE ${quoted}.job SET state='failed' WHERE id=$1`, [failed]);
      await enqueueProfile({ profileId: 91 });
      await boss.stop();
      await assert.rejects(repair(), /terminalConflicts/);
      await database.query(`UPDATE crawl_work SET last_error=$2 WHERE job_id=$1`, [failed,
        JSON.stringify({ code: 'INVALID_PROFILE_RESPONSE', retryable: false, failedAt: new Date().toISOString() })]);
      const resolved = await repair();
      assert.equal(resolved.before.failedProfilesToPreserve, 1);
      assert.equal(resolved.canceled, 1);
      assert.equal(resolved.after.liveJobs, 0);
      const failure = (await database.query("SELECT state,last_error FROM crawl_work WHERE key='91'")).rows[0];
      assert.equal(failure.state, 'failed');
      assert.equal(failure.last_error.code, 'INVALID_PROFILE_RESPONSE');
    });
  } finally {
    await boss.stop();
    await database.end();
    await admin.query('DROP SCHEMA ' + quoted + ' CASCADE');
    await admin.end();
  }
});
