import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { JobResult } from 'pg-boss';
import { boss, database, queueDb, queueSchema, transaction } from './database.js';
import { adoptProfileWork } from './features/profile/work.js';

export type WorkQueue = 'profile' | 'discovery';
export interface WorkJob {
  id: string;
  data: unknown;
  retryCount: number;
  retryLimit: number;
  signal?: AbortSignal;
  skipReason?: string;
}

export class Deferred extends Error {
  constructor(public until: Date, public code = 'RATE_LIMITED', public delaySource?: 'retry-after' | 'fallback') { super(code); }
}

export async function reserveWork(client: PoolClient, queue: WorkQueue, key: string, data: object) {
  const id = randomUUID();
  const inserted = await client.query(`INSERT INTO crawl_work (queue, key, data, job_id)
    VALUES ($1, $2, $3, $4) ON CONFLICT (queue, key) DO NOTHING RETURNING job_id`,
  [queue, key, JSON.stringify(data), id]);
  if (!inserted.rowCount) return null;
  const sent = await boss.send(queue, { ...data, workKey: key }, { id, db: queueDb(client) });
  if (!sent) throw new Error('Reserved work could not be queued.');
  return sent;
}

export async function completeWork(client: PoolClient, job: WorkJob, output: object) {
  await client.query(`UPDATE crawl_work SET state = 'completed',
    output = $2::jsonb || CASE WHEN output ? 'dedup' THEN jsonb_build_object('dedup', output->'dedup') ELSE '{}'::jsonb END,
    updated_at = NOW()
    WHERE job_id = $1`, [job.id, JSON.stringify(output)]);
}

// Lock before committing a handoff. A stale attempt or manual replay cannot
// overwrite a newer generation, even if the old process survived expiration.
export async function lockWork(client: PoolClient, job: WorkJob) {
  const result = await client.query(`SELECT state FROM crawl_work WHERE job_id = $1 FOR UPDATE`, [job.id]);
  return result.rows[0]?.state === 'pending';
}

export async function deferWork(job: WorkJob, until: Date, code: string, delaySource?: 'retry-after' | 'fallback') {
  return transaction(async client => {
    if (!await lockWork(client, job)) return;
    const { rows: [work] } = await client.query('SELECT queue, key, data FROM crawl_work WHERE job_id = $1', [job.id]);
    const id = randomUUID();
    const sent = await boss.send(work.queue, { ...work.data, workKey: work.key }, {
      id, startAfter: until, retryLimit: Math.max(0, job.retryLimit - job.retryCount), db: queueDb(client),
    });
    if (!sent) throw new Error('Deferred work could not be queued.');
    await client.query(`UPDATE crawl_work SET job_id = $2, output = $3,
      last_error = CASE WHEN $4 THEN $3::jsonb ELSE last_error END, updated_at = NOW() WHERE job_id = $1`,
      [job.id, id, JSON.stringify({ code, jobId: job.id, httpStatus: code === 'RATE_LIMITED' ? 429 : null,
        scope: 'job', delaySource, deferredUntil: until.toISOString(), willRetry: true }), code === 'RATE_LIMITED']);
  }, job.signal);
}

// Upgrade cleanup for the previous global policy. Only pending deliveries
// explicitly deferred by that policy are made ready; new per-job Retry-After
// deadlines, paused Discovery, active jobs, and ordinary retries are untouched.
export async function releaseLegacyCooldown() {
  const quotedSchema = '"' + queueSchema.replaceAll('"', '""') + '"';
  return transaction(async client => {
    await client.query('SELECT id FROM crawl_control WHERE id FOR UPDATE');
    const { rowCount } = await client.query(`WITH released AS (
      UPDATE ${quotedSchema}.job j SET start_after = NOW()
      FROM crawl_work w WHERE j.id = w.job_id AND j.name = w.queue
        AND j.state IN ('created', 'retry') AND w.state = 'pending'
        AND w.output->>'code' = 'RATE_LIMITED'
        AND COALESCE(w.output->>'scope', '') <> 'job'
      RETURNING j.id
    ) UPDATE crawl_work w SET output = w.output || '{"code":"LEGACY_COOLDOWN_RELEASED"}'::jsonb,
      updated_at = NOW() FROM released r WHERE w.job_id = r.id`);
    await client.query("UPDATE crawl_control SET blocked_until = '-infinity', rate_limit_count = 0 WHERE id");
    return rowCount ?? 0;
  });
}

export async function recordFailure(job: WorkJob, output: object, terminal: boolean) {
  await database.query(`UPDATE crawl_work SET state = $2, last_error = $3, updated_at = NOW()
    WHERE job_id = $1 AND state = 'pending'`, [job.id, terminal ? 'failed' : 'pending', JSON.stringify(output)]);
}

// Adopt pre-Discovery jobs too. Their queued data and failures then survive
// pg-boss retention just like newly reserved work.
export async function beginWork(queue: WorkQueue, job: WorkJob) {
  delete job.skipReason;
  if (queue === 'profile') return transaction(async client => {
    if (!await adoptProfileWork(client, job)) return undefined;
    const result = await client.query(`UPDATE crawl_work SET attempts = attempts + 1, updated_at = NOW()
      WHERE job_id = $1 AND state = 'pending' RETURNING attempts`, [job.id]);
    return result.rows[0]?.attempts as number | undefined;
  }, job.signal);
  const key = job.data && typeof job.data === 'object' && 'workKey' in job.data ? job.data.workKey : undefined;
  if (typeof key !== 'string') await database.query(`INSERT INTO crawl_work (queue, key, data, job_id)
    VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
  [queue, `job:${job.id}`, JSON.stringify(job.data ?? null), job.id]);
  const result = await database.query(`UPDATE crawl_work SET attempts = attempts + 1, updated_at = NOW()
    WHERE job_id = $1 AND state = 'pending' RETURNING attempts`, [job.id]);
  return result.rows[0]?.attempts as number | undefined;
}

export async function replayWork(queue: WorkQueue, key: string) {
  return transaction(async client => {
    const { rows: [work] } = await client.query('SELECT * FROM crawl_work WHERE queue = $1 AND key = $2 FOR UPDATE', [queue, key]);
    if (!work) throw new Error('No work record found.');
    if (work.state === 'pending') throw new Error('Work is still pending; inspect or reconcile it before replaying.');
    if (work.state === 'superseded') throw new Error(`Work was superseded; inspect canonical key ${work.output?.dedup?.canonicalKey ?? 'unknown'}.`);
    if (queue === 'profile') {
      const saved = await client.query('SELECT 1 FROM profiles WHERE profile_id::text = $1 OR username = $2',
        [work.data?.profileId?.toString(), work.data?.username]);
      if (work.state === 'completed' || saved.rowCount) throw new Error('Profile is already saved/completed. Use enqueue -- <handle> --refresh for an intentional refresh.');
    }
    const id = randomUUID();
    const sent = await boss.send(queue, { ...work.data, workKey: key }, { id, db: queueDb(client) });
    if (!sent) throw new Error('Replay could not be queued.');
    await client.query(`UPDATE crawl_work SET job_id = $3, state = 'pending', output = NULL, updated_at = NOW()
      WHERE queue = $1 AND key = $2`, [queue, key, id]);
    return id;
  });
}

// Covers exhausted crash/expiration attempts that never reached an error handler.
// Run at startup and periodically, using a bounded rotating batch.
export async function reconcileWork() {
  const { rows } = await database.query(`SELECT job_id, queue FROM crawl_work WHERE state = 'pending'
    ORDER BY updated_at LIMIT 100`);
  for (const work of rows) {
    const job = await boss.getJobById(work.queue, work.job_id);
    if (!job || ['failed', 'cancelled', 'completed'].includes(job.state)) {
      await recordFailure({ id: work.job_id } as WorkJob, {
        code: 'JOB_UNFINISHED', stage: 'queue', jobId: work.job_id,
        message: 'Queue job ended or expired without a committed handoff. Inspect and replay.',
        queueState: job?.state ?? 'missing', failedAt: new Date().toISOString(), willRetry: false,
      }, true);
    } else {
      await database.query(`UPDATE crawl_work SET updated_at = NOW() WHERE job_id = $1 AND state = 'pending'`, [work.job_id]);
    }
  }
}

export const skippedResult = (job: WorkJob): JobResult => ({ id: job.id, status: 'completed',
  output: { skipped: true, reason: job.skipReason ?? 'stale_work' } });

export async function runTrackedJob(queue: WorkQueue, job: WorkJob, run: (job: WorkJob) => Promise<JobResult>) {
  try {
    const attempt = await beginWork(queue, job);
    if (!attempt) {
      if (queue === 'profile') console.log(JSON.stringify({ event: 'profile.skipped', jobId: job.id, reason: job.skipReason ?? 'stale_work' }));
      return skippedResult(job);
    }
    const result = await run(job);
    if (result.status !== 'completed') {
      result.output.attempt = attempt;
      await recordFailure(job, result.output, result.status === 'deadletter' || job.retryCount >= job.retryLimit);
    }
    return result;
  } catch (error) {
    if (error instanceof Deferred) {
      await deferWork(job, error.until, error.code, error.delaySource);
      const output = { deferred: true, code: error.code, scope: 'job', delaySource: error.delaySource, until: error.until.toISOString() };
      if (error.code === 'RATE_LIMITED') console.log(JSON.stringify({ event: 'job.rate_limited', queue, jobId: job.id, ...output }));
      return { id: job.id, status: 'completed' as const, output };
    }
    // A failed status write must itself fail the queue job, never acknowledge it.
    // Reconciliation preserves a visible failure if even the last attempt crashes.
    throw new Error('Could not update durable work state; inspect database availability.');
  }
}
