import type { Pool } from 'pg';
import type { QueueHealth, QueueHealthResponse, QueueName, QueueStatus } from './contracts.js';

const queues: QueueName[] = ['profile', 'discovery'];
export const staleAfterSeconds = 30;
const cacheMs = 5_000;
const slowCacheMs = 60_000;

/** One shared sample per API process, including concurrent requests. Rejections are never cached. */
export function cachedSample<T>(read: () => Promise<T>, ttl: number, now = Date.now) {
  let cached: { value: T; expires: number } | undefined;
  let pending: Promise<T> | undefined;
  return () => {
    if (cached && now() < cached.expires) return Promise.resolve(cached.value);
    if (!pending) {
      // TTL starts before collection: a slow query must not make an old snapshot look new.
      const started = now();
      pending = read().then(value => {
        cached = { value, expires: started + ttl };
        return value;
      }).finally(() => { pending = undefined; });
    }
    return pending;
  };
}

export function queueStatus(queue: Pick<QueueHealth, 'counts' | 'capturedAt'> & { lastCompletedAt?: string | null }, paused: boolean, observed: number, waitingSince?: number): QueueStatus {
  if (!queue.counts) return 'unavailable';
  if (!queue.capturedAt || observed - Date.parse(queue.capturedAt) > staleAfterSeconds * 1000
    || Date.parse(queue.capturedAt) > observed + 5_000) return 'stale';
  if (paused) return 'paused';
  if (queue.counts.active > 0) return 'processing';
  if (queue.counts.ready > 0 && queue.lastCompletedAt && observed - Date.parse(queue.lastCompletedAt) <= 30_000
    && Date.parse(queue.lastCompletedAt) <= observed + 5_000) return 'progress-observed';
  if (queue.counts.ready > 0) return waitingSince !== undefined && observed - waitingSince >= 120_000 ? 'possibly-stalled' : 'waiting';
  return queue.counts.deferred > 0 ? 'scheduled' : 'idle';
}

export function quoteQueueSchema(schema: string) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(schema)) throw new Error('QUEUE_SCHEMA must be a PostgreSQL identifier (1–63 ASCII characters).');
  return `"${schema}"`;
}

interface QueueRow {
  name: QueueName;
  capturedAt: Date | null;
  ready: number;
  deferred: number;
  active: number;
  failed: number;
  lastCompletedAt: Date | null;
}
interface ActivityRow { name: QueueName; rateLimited: number; nextRetryAt: Date | null; oldestActiveAt: Date | null; overdueActive: number }
interface HistoryRow { name: QueueName; capturedAt: Date; ready: number }
interface FailureRow { jobId: string; queue: QueueName; code: string | null; stage: string | null; attempts: number; failedAt: Date }

const safeCode = (value: string | null) => value && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : 'UNKNOWN';
const safeStage = (value: string | null) => ['input', 'fetch', 'save', 'enqueue', 'queue'].includes(value ?? '') ? value! : 'unknown';

export function createQueueHealthReader(database: Pick<Pool, 'query'>, schema = 'pgboss', now = Date.now) {
  const queueSchema = quoteQueueSchema(schema);
  let schemaChecked = false;
  const waiting = new Map<QueueName, { since: number; last: number }>();

  const readSlow = cachedSample(async () => {
    const { rows: [totals] } = await database.query<{ observedAt: Date; totalProfiles: number }>(`
      SELECT NOW() AS "observedAt", (SELECT count(*)::int FROM profiles) AS "totalProfiles"`);
    const { rows: history } = await database.query<HistoryRow>(`
      SELECT q.name, h.captured_on AS "capturedAt", h.ready_count AS ready
      FROM unnest($1::text[]) AS q(name)
      CROSS JOIN LATERAL (
        SELECT captured_on, ready_count FROM ${queueSchema}.queue_stats
        WHERE name = q.name AND captured_on >= NOW() - INTERVAL '15 minutes'
        ORDER BY captured_on DESC LIMIT 120
      ) h ORDER BY q.name, h.captured_on`, [queues]);
    return { observedAt: totals!.observedAt.toISOString(), totalProfiles: totals!.totalProfiles, history };
  }, slowCacheMs, now);

  return cachedSample(async (): Promise<QueueHealthResponse> => {
    if (!schemaChecked) {
      const { rows } = await database.query<{ version: number }>(`SELECT version FROM ${queueSchema}.version`);
      // These queries are verified against the installed pg-boss 12.28.1 schema.
      if (rows.length !== 1 || rows[0]!.version !== 38) throw new Error('Queue monitor requires pg-boss schema version 38.');
      schemaChecked = true;
    }
    const { rows: [progress] } = await database.query<{ observedAt: Date; newProfiles: number; lastSavedAt: Date | null; discoveryPaused: boolean }>(`
      SELECT NOW() AS "observedAt",
        (SELECT count(*)::int FROM profiles WHERE created_at >= NOW() - INTERVAL '5 minutes' AND created_at <= NOW()) AS "newProfiles",
        (SELECT max(updated_at) FROM profiles) AS "lastSavedAt",
        discovery_paused AS "discoveryPaused" FROM crawl_control WHERE id`);
    if (!progress) throw new Error('Crawl control is not initialized.');
    const { rows: current } = await database.query<QueueRow>(`
      SELECT name, monitor_on AS "capturedAt", ready_count AS ready, deferred_count AS deferred,
        active_count AS active, failed_count AS failed,
        (SELECT max(updated_at) FROM crawl_work WHERE queue = q.name AND state = 'completed') AS "lastCompletedAt"
      FROM ${queueSchema}.queue q WHERE name = ANY($1)`, [queues]);
    const { rows: activity } = await database.query<ActivityRow>(`
      SELECT q.name,
        COALESCE(rate_limited.count, 0)::int AS "rateLimited",
        rate_limited.next_retry_at AS "nextRetryAt",
        active.oldest_active_at AS "oldestActiveAt",
        COALESCE(active.overdue, 0)::int AS "overdueActive"
      FROM unnest($1::text[]) AS q(name)
      LEFT JOIN LATERAL (
        WITH future_jobs AS MATERIALIZED (
          SELECT id, name, start_after FROM ${queueSchema}.job
          WHERE name = q.name AND state < 'active' AND NOT blocked AND start_after > NOW()
        )
        SELECT count(*) AS count, min(j.start_after) AS next_retry_at
        FROM future_jobs j JOIN crawl_work w ON w.job_id = j.id AND w.queue = j.name
        WHERE w.state = 'pending'
          AND w.output->>'code' = 'RATE_LIMITED' AND w.output->>'scope' = 'job'
          AND w.output->>'deferredUntil' = to_char(j.start_after AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ) rate_limited ON true
      LEFT JOIN LATERAL (
        SELECT min(j.started_on) AS oldest_active_at,
          count(*) FILTER (WHERE j.started_on + make_interval(secs => j.expire_seconds + 30) < NOW()) AS overdue
        FROM ${queueSchema}.job j WHERE j.name = q.name AND j.state = 'active'
      ) active ON true`, [queues]);
    const { rows: failures } = await database.query<FailureRow>(`
      SELECT job_id AS "jobId", queue, last_error->>'code' AS code, last_error->>'stage' AS stage,
        attempts, updated_at AS "failedAt" FROM crawl_work WHERE state = 'failed' AND queue = ANY($1)
      ORDER BY updated_at DESC, job_id LIMIT 10`, [queues]);
    const slow = await readSlow();
    const observed = progress.observedAt.getTime();
    return {
      observedAt: progress.observedAt.toISOString(), slowObservedAt: slow.observedAt, staleAfterSeconds,
      progress: { newProfiles: progress.newProfiles, perMinute: progress.newProfiles / 5,
        lastSavedAt: progress.lastSavedAt?.toISOString() ?? null, totalProfiles: slow.totalProfiles },
      discoveryPaused: progress.discoveryPaused,
      queues: queues.map(name => {
        const row = current.find(row => row.name === name);
        const detail = activity.find(row => row.name === name);
        const queue = { counts: row ? { ready: row.ready, deferred: row.deferred, active: row.active, failed: row.failed } : null,
          capturedAt: row?.capturedAt?.toISOString() ?? null,
          lastCompletedAt: name === 'profile' ? progress.lastSavedAt?.toISOString() ?? null : row?.lastCompletedAt?.toISOString() ?? null };
        const paused = name === 'discovery' && progress.discoveryPaused;
        const preliminary = queueStatus(queue, paused, observed);
        if (preliminary === 'waiting') {
          const previous = waiting.get(name);
          // Unobserved intervals and database-clock changes cannot establish a continuous stall.
          waiting.set(name, { since: previous && observed >= previous.last && observed - previous.last <= 30_000 ? previous.since : observed, last: observed });
        } else waiting.delete(name);
        return { name, ...queue, status: queueStatus(queue, paused, observed, waiting.get(name)?.since),
          rateLimited: detail?.rateLimited ?? 0, nextRetryAt: detail?.nextRetryAt?.toISOString() ?? null,
          oldestActiveAt: detail?.oldestActiveAt?.toISOString() ?? null, overdueActive: detail?.overdueActive ?? 0,
          history: slow.history.filter(row => row.name === name).map(row => ({ capturedAt: row.capturedAt.toISOString(), ready: row.ready })) };
      }),
      failures: failures.map(row => ({ ...row, code: safeCode(row.code), stage: safeStage(row.stage), failedAt: row.failedAt.toISOString() })),
    };
  }, cacheMs, now);
}
