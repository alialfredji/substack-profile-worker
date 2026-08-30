import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Pool } from 'pg';
import { PgBoss } from 'pg-boss';
import { createQueueHealthReader } from '../api/queue-health.js';
import { profileSchema } from '../src/features/profile/db.js';

test('PostgreSQL queue health: real pg-boss states, durable deferrals, fresh progress, and SELECT-only access', {
  skip: !process.env.PROFILE_TEST_DATABASE_URL, timeout: 30_000,
}, async () => {
  const schema = `health_${randomUUID().replaceAll('-', '')}`;
  const role = `${schema}_reader`;
  const admin = new Pool({ connectionString: process.env.PROFILE_TEST_DATABASE_URL });
  const database = new Pool({ connectionString: process.env.PROFILE_TEST_DATABASE_URL, options: `-c search_path=${schema}`, max: 3 });
  const boss = new PgBoss({ connectionString: process.env.PROFILE_TEST_DATABASE_URL!, schema, supervise: false, schedule: false });
  boss.on('error', () => {});
  let reader: Pool | undefined;
  let clock = Date.now();
  await admin.query(`CREATE SCHEMA ${schema}`);
  try {
    await boss.start();
    await database.query(profileSchema);
    await database.query(await readFile(new URL('../migrations/001-discovery.sql', import.meta.url), 'utf8'));
    for (const name of ['profile', 'discovery']) await boss.createQueue(name, { expireInSeconds: 300 });
    await admin.query(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    await admin.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    await admin.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${role}`);
    // Role permissions, not transaction_read_only, must prevent mutations.
    reader = new Pool({ connectionString: process.env.PROFILE_TEST_DATABASE_URL, options: `-c search_path=${schema} -c role=${role}`, max: 2 });
    const read = createQueueHealthReader(reader, schema, () => clock);
    const next = () => { clock += 60_001; return read(); };

    const empty = await read();
    assert.equal(empty.progress.newProfiles, 0);
    assert.equal(empty.progress.lastSavedAt, null);
    assert.equal(empty.queues[0]!.status, 'stale', 'uncollected counts are not proof of idleness');

    await database.query(`INSERT INTO profiles(profile_id,username,payload,created_at,updated_at) VALUES
      (1,'old','{}',NOW()-INTERVAL '1 day',NOW()-INTERVAL '1 day'), (2,'new','{}',NOW(),NOW())`);
    await database.query(`UPDATE profiles SET updated_at=NOW() WHERE profile_id=1`);
    const ready = await boss.send('profile', {});
    const [active] = await boss.fetch('profile');
    assert.equal(active!.id, ready);
    await boss.send('profile', {});
    const until = new Date(Date.now() + 3_600_000);
    const rateId = await boss.send('profile', {}, { startAfter: until });
    const ordinaryId = await boss.send('profile', {}, { startAfter: until });
    await database.query(`INSERT INTO crawl_work(queue,key,job_id,data,output) VALUES
      ('profile','rate',$1,'{}',$2), ('profile','ordinary',$3,'{}',$4)`,
    [rateId, { code: 'RATE_LIMITED', scope: 'job', deferredUntil: until.toISOString() }, ordinaryId,
      { code: 'RATE_LIMITED', scope: 'job', deferredUntil: new Date(until.getTime() - 60_000).toISOString() }]);
    // A completed deferral is queue activity, not a saved profile.
    const oldDelivery = await boss.send('discovery', {});
    const [delivery] = await boss.fetch('discovery');
    await boss.complete('discovery', delivery!.id, { deferred: true });
    assert.equal(delivery!.id, oldDelivery);
    const failureId = randomUUID();
    await database.query(`INSERT INTO crawl_work(queue,key,job_id,data,state,attempts,last_error)
      VALUES ('discovery','failure',$1,'{"secret":"payload"}','failed',3,$2)`,
    [failureId, { code: 'HTTP_404', stage: 'fetch', message: 'private credentials', payload: 'private' }]);
    await database.query(`UPDATE ${schema}.queue SET monitor_on=NOW(), ready_count=1, active_count=1, deferred_count=2 WHERE name='profile'`);
    await database.query(`UPDATE ${schema}.queue SET monitor_on=NOW() WHERE name='discovery'`);
    await database.query(`INSERT INTO ${schema}.queue_stats(name,ready_count,captured_on) VALUES
      ('profile',4,NOW()-INTERVAL '1 minute'),('profile',1,NOW())`);
    const snapshot = await next();
    assert.equal(snapshot.progress.totalProfiles, 2);
    assert.equal(snapshot.progress.newProfiles, 1, 'updates and completed deferrals are not new profiles');
    assert.equal(snapshot.progress.perMinute, 0.2);
    assert.ok(snapshot.progress.lastSavedAt);
    const profile = snapshot.queues.find(queue => queue.name === 'profile')!;
    assert.equal(profile.status, 'processing');
    assert.deepEqual(profile.counts, { ready: 1, deferred: 2, active: 1, failed: 0 });
    assert.equal(profile.rateLimited, 1, 'only current job-scoped rate deadlines count, not old deferral metadata');
    assert.equal(profile.nextRetryAt, until.toISOString());
    assert.ok(profile.oldestActiveAt);
    assert.equal(profile.history.length, 2);
    assert.equal(snapshot.failures[0]!.code, 'HTTP_404');
    assert.ok(!/private|secret|payload/.test(JSON.stringify(snapshot)));

    await database.query(`UPDATE crawl_control SET discovery_paused=true,blocked_until=NOW()+INTERVAL '1 day',rate_limit_count=8`);
    const paused = await next();
    assert.equal(paused.queues.find(queue => queue.name === 'discovery')!.status, 'paused');
    assert.equal(paused.queues[0]!.status, 'processing', 'obsolete global cooldown cannot stop profile status');
    await database.query(`UPDATE ${schema}.queue SET monitor_on=NOW()-INTERVAL '2 minutes'`);
    assert.ok((await next()).queues.every(queue => queue.status === 'stale'));
    await database.query(`UPDATE crawl_work SET last_error='{"code":"secret token / SQL", "stage":"private"}' WHERE job_id=$1`, [failureId]);
    assert.equal((await next()).failures[0]!.code, 'UNKNOWN');
    await database.query(`UPDATE ${schema}.job SET started_on=NOW()-INTERVAL '10 minutes' WHERE id=$1`, [active!.id]);
    assert.equal((await next()).queues[0]!.overdueActive, 1);
    await boss.deleteQueue('discovery');
    const missing = (await next()).queues[1]!;
    assert.equal(missing.status, 'unavailable');
    assert.equal(missing.counts, null);
    for (const sql of [`UPDATE ${schema}.job SET state='cancelled'`, 'DELETE FROM crawl_work', `CREATE TABLE ${schema}.forbidden(id int)`]) {
      await assert.rejects(reader.query(sql), (error: { code?: string }) => error.code === '42501');
    }
    await assert.rejects(createQueueHealthReader(reader, 'does_not_exist')());
    await database.query(`UPDATE ${schema}.version SET version=999`);
    await assert.rejects(createQueueHealthReader(reader, schema)(), /schema version 38/);
    await database.query(`UPDATE ${schema}.version SET version=38`);
  } finally {
    await reader?.end();
    await boss.stop();
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
    await admin.end();
  }
});

test('queue health stays bounded on 100,000 retained deliveries and collection does not claim jobs', {
  skip: !process.env.PROFILE_TEST_DATABASE_URL, timeout: 30_000,
}, async t => {
  const schema = `health_load_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: process.env.PROFILE_TEST_DATABASE_URL });
  const database = new Pool({ connectionString: process.env.PROFILE_TEST_DATABASE_URL, options: `-c search_path=${schema}`, max: 2 });
  const boss = new PgBoss({ connectionString: process.env.PROFILE_TEST_DATABASE_URL!, schema,
    supervise: false, schedule: false, persistQueueStats: true, queueStatRetentionDays: 7,
    monitorIntervalSeconds: 10, superviseIntervalSeconds: 5 });
  boss.on('error', () => {});
  await admin.query(`CREATE SCHEMA ${schema}`);
  try {
    await boss.start();
    await database.query(profileSchema);
    await database.query(await readFile(new URL('../migrations/001-discovery.sql', import.meta.url), 'utf8'));
    for (const name of ['profile', 'discovery']) await boss.createQueue(name);
    await database.query(`INSERT INTO ${schema}.job(name,data,state,completed_on)
      SELECT CASE WHEN n % 2 = 0 THEN 'profile' ELSE 'discovery' END, '{}', 'completed', NOW()
      FROM generate_series(1,50000) n`);
    await database.query(`INSERT INTO ${schema}.job(name,data)
      SELECT CASE WHEN n % 2 = 0 THEN 'profile' ELSE 'discovery' END, '{}' FROM generate_series(1,50000) n`);
    await database.query(`INSERT INTO crawl_work(queue,key,job_id,data,state)
      SELECT name,id::text,id,'{}',CASE WHEN state='completed' THEN 'completed' ELSE 'pending' END FROM ${schema}.job`);
    await database.query(`INSERT INTO profiles(profile_id,username,payload)
      SELECT n,'fixture' || n,'{}' FROM generate_series(1,10000) n`);
    await database.query(`ANALYZE ${schema}.job`);
    await database.query('ANALYZE crawl_work');
    await database.query('ANALYZE profiles');
    const collectionStart = performance.now();
    await boss.supervise();
    const collectionMs = performance.now() - collectionStart;
    const start = performance.now();
    const sample = await createQueueHealthReader(database, schema)();
    const readMs = performance.now() - start;
    assert.equal(sample.progress.totalProfiles, 10000);
    assert.ok(sample.queues.every(queue => queue.counts?.ready === 25000 && queue.counts.active === 0));
    assert.ok(sample.queues.every(queue => queue.history.length > 0 && queue.history.length <= 120));
    assert.ok(sample.failures.length <= 10);
    assert.equal((await database.query(`SELECT count(*) FROM ${schema}.job WHERE state='active'`)).rows[0].count, '0');
    t.diagnostic(`100k jobs / 100k work / 10k profiles: collection ${collectionMs.toFixed(1)} ms, uncached full monitor read ${readMs.toFixed(1)} ms (local fixture, not a throughput benchmark).`);
  } finally {
    await boss.stop();
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
