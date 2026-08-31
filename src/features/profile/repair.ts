import type { PoolClient } from 'pg';
import { subscriptionAuthors } from './worker.js';
import type { Profile } from './db.js';

export const quoteSchema = (schema: string) => '"' + schema.replaceAll('"', '""') + '"';
const validId = (value: string) => `CASE WHEN ${value} ~ '^[1-9][0-9]{0,15}$'
  THEN CASE WHEN (${value})::numeric <= 9007199254740991 THEN ${value} END END`;

function sources(schema: string) {
  return `work_ids AS MATERIALIZED (
    SELECT w.*, ${validId("COALESCE(w.data->>'profileId', w.output->>'profileId')")} AS pid
    FROM crawl_work w WHERE queue = 'profile'
  ), live AS MATERIALIZED (
    SELECT j.*, ${validId("j.data->>'profileId'")} AS pid,
      w.key AS work_key, w.state AS work_state, w.last_error
    FROM ${quoteSchema(schema)}.job j LEFT JOIN work_ids w ON w.job_id = j.id
    WHERE j.name = 'profile' AND j.state IN ('created', 'retry', 'active')
  ), grouped AS (
    SELECT pid, count(*) AS n FROM live GROUP BY pid
  ), terminal_suppressions AS (
    SELECT DISTINCT ON(w.pid) w.pid,w.job_id FROM work_ids w
    WHERE w.state='failed' AND w.last_error->>'retryable'='false'
      AND w.last_error->>'failedAt' ~ '^\\d{4}-\\d{2}-\\d{2}T'
      AND EXISTS(SELECT 1 FROM live l WHERE l.pid=w.pid)
      AND NOT EXISTS(SELECT 1 FROM profiles p WHERE p.profile_id::text=w.pid)
      AND NOT EXISTS(SELECT 1 FROM live l WHERE l.pid=w.pid AND
        (l.retry_count<>0 OR COALESCE((SELECT attempts FROM work_ids x WHERE x.job_id=l.id),0)<>0
          OR l.created_on>(w.last_error->>'failedAt')::timestamptz))
    ORDER BY w.pid,(w.last_error->>'failedAt') DESC,w.job_id
  ), missing_handoffs AS (
    SELECT p.profile_id::text AS pid FROM profiles p
    WHERE NOT EXISTS (SELECT 1 FROM work_ids w WHERE w.pid = p.profile_id::text
      AND (w.output->>'saved' = 'true' OR w.output->>'handoffRepaired' = 'true'))
  )`;
}

export interface RepairReport {
  observedAt: string;
  savedProfiles: number;
  liveJobs: number;
  distinctUnsaved: number;
  savedJobs: number;
  extraUnsaved: number;
  noncanonicalLive: number;
  noncanonicalHistory: number;
  missingHandoffs: number;
  failedProfilesToPreserve: number;
  activeJobs: number;
  unresolvedJobs: number;
  refreshJobs: number;
  orphanedWork: number;
  terminalConflicts: number;
  identityConflicts: number;
  staleDeliveries: number;
  discoveryDuplicates: number;
  completedListsQueued: number;
}

export async function inspectProfileRepair(client: PoolClient, schema: string): Promise<RepairReport> {
  const { rows: [row] } = await client.query(`WITH ${sources(schema)} SELECT
    NOW() AS "observedAt", (SELECT count(*) FROM profiles)::int AS "savedProfiles",
    (SELECT count(*) FROM live)::int AS "liveJobs",
    (SELECT count(*) FROM grouped g LEFT JOIN profiles p ON p.profile_id::text = g.pid WHERE p.profile_id IS NULL)::int AS "distinctUnsaved",
    (SELECT count(*) FROM live l JOIN profiles p ON p.profile_id::text = l.pid)::int AS "savedJobs",
    (SELECT COALESCE(sum(g.n - 1),0) FROM grouped g LEFT JOIN profiles p ON p.profile_id::text = g.pid WHERE p.profile_id IS NULL)::int AS "extraUnsaved",
    (SELECT count(*) FROM live WHERE work_key IS DISTINCT FROM pid OR data->>'workKey' IS DISTINCT FROM pid)::int AS "noncanonicalLive",
    (SELECT count(*) FROM work_ids WHERE pid IS NOT NULL AND key <> pid AND state <> 'superseded')::int AS "noncanonicalHistory",
    (SELECT count(*) FROM missing_handoffs)::int AS "missingHandoffs",
    (SELECT count(*) FROM terminal_suppressions)::int AS "failedProfilesToPreserve",
    (SELECT count(*) FROM ${quoteSchema(schema)}.job WHERE name IN ('profile','discovery') AND state = 'active')::int AS "activeJobs",
    (SELECT count(*) FROM live WHERE pid IS NULL OR jsonb_typeof(data->'profileId') <> 'number')::int AS "unresolvedJobs",
    (SELECT count(*) FROM live WHERE data ? 'refresh')::int AS "refreshJobs",
    (SELECT count(*) FROM work_ids w LEFT JOIN ${quoteSchema(schema)}.job j ON j.name='profile' AND j.id=w.job_id
      WHERE w.state='pending' AND (j.id IS NULL OR j.state NOT IN ('created','retry','active')))::int AS "orphanedWork",
    (SELECT count(*) FROM work_ids w LEFT JOIN profiles p ON p.profile_id::text=w.pid
      WHERE p.profile_id IS NULL AND w.state IN ('completed','failed') AND
        (w.state='completed' OR (EXISTS(SELECT 1 FROM grouped g WHERE g.pid=w.pid)
          AND NOT EXISTS(SELECT 1 FROM terminal_suppressions s WHERE s.pid=w.pid))))::int AS "terminalConflicts",
    ((SELECT count(*) FROM work_ids WHERE key ~ '^[0-9]+$' AND key IS DISTINCT FROM pid) +
      (SELECT count(*) FROM live l JOIN work_ids w ON w.job_id=l.id WHERE l.pid IS DISTINCT FROM w.pid))::int AS "identityConflicts",
    (SELECT count(*) FROM live WHERE (work_key IS NULL AND data ? 'workKey') OR work_state IN ('completed','failed','superseded'))::int AS "staleDeliveries",
    (SELECT count(*) FROM (SELECT data->>'profileId', COALESCE(data->>'list','legacy') FROM ${quoteSchema(schema)}.job
      WHERE name='discovery' AND state IN ('created','retry','active') GROUP BY 1,2 HAVING count(*)>1) d)::int AS "discoveryDuplicates",
    (SELECT count(*) FROM ${quoteSchema(schema)}.job j JOIN crawl_work w ON w.queue='discovery'
      AND w.key=(j.data->>'profileId')||':'||(j.data->>'list') AND w.state='completed'
      WHERE j.name='discovery' AND j.state IN ('created','retry','active'))::int AS "completedListsQueued"`);
  return { ...row, observedAt: row.observedAt.toISOString() };
}

export function repairBlockers(report: RepairReport): string[] {
  return (['activeJobs', 'unresolvedJobs', 'refreshJobs', 'orphanedWork', 'terminalConflicts',
    'identityConflicts', 'staleDeliveries', 'discoveryDuplicates', 'completedListsQueued'] as const)
    .filter(key => report[key] !== 0).map(key => `${key}: ${report[key]}`);
}

export function repairRemaining(report: RepairReport): number {
  return report.savedJobs + report.extraUnsaved + report.noncanonicalLive + report.noncanonicalHistory + report.missingHandoffs + report.failedProfilesToPreserve;
}

// Narrow offline insert, matching pg-boss 12.28.1 queue defaults. No supervision,
// initialization, notifications or HTTP is started by the repair command.
async function recoverHandoffs(client: PoolClient, schema: string) {
  const { rows } = await client.query(`SELECT p.* FROM profiles p JOIN repair_handoffs h ON h.pid=p.profile_id::text`);
  const authors = new Map<number, object>();
  for (const row of rows) {
    if (!row.payload || typeof row.payload !== 'object' || Array.isArray(row.payload)
      || (row.payload.subscriptions != null && (!Array.isArray(row.payload.subscriptions)
        || row.payload.subscriptions.some((s: unknown) => !s || typeof s !== 'object'
          || !('publication' in s) || !s.publication || typeof s.publication !== 'object')))) {
      throw new Error('Stored subscription payload cannot be recovered safely. No repair was committed.');
    }
    for (const author of subscriptionAuthors({ profileId: Number(row.profile_id), payload: row.payload } as Profile)) {
      authors.set(author.profileId!, author);
    }
  }
  await client.query(`CREATE TEMP TABLE repair_new_jobs (queue text, key text, data jsonb, job_id uuid) ON COMMIT DROP`);
  await client.query(`WITH inserted AS (
    INSERT INTO crawl_work (queue,key,data,job_id)
    SELECT 'profile', a.data->>'profileId', a.data, gen_random_uuid()
    FROM jsonb_array_elements($1::jsonb) a(data)
    WHERE NOT EXISTS (SELECT 1 FROM profiles p WHERE p.profile_id::text=a.data->>'profileId')
    ON CONFLICT DO NOTHING RETURNING queue,key,data,job_id
  ) INSERT INTO repair_new_jobs SELECT * FROM inserted`, [JSON.stringify([...authors.values()])]);
  await client.query(`WITH inserted AS (
    INSERT INTO crawl_work (queue,key,data,job_id)
    SELECT 'discovery', h.pid||':'||l.list, jsonb_build_object('profileId',h.pid::bigint,'list',l.list), gen_random_uuid()
    FROM repair_handoffs h CROSS JOIN (VALUES ('subscribers'),('followers'),('following')) l(list)
    WHERE NOT EXISTS (SELECT 1 FROM crawl_work w WHERE w.queue='discovery' AND w.key=h.pid)
    ON CONFLICT DO NOTHING RETURNING queue,key,data,job_id
  ) INSERT INTO repair_new_jobs SELECT * FROM inserted`);
  const inserted = await client.query(`INSERT INTO ${quoteSchema(schema)}.job
    (id,name,data,expire_seconds,deletion_seconds,keep_until,retry_limit,retry_delay,retry_backoff,retry_delay_max,policy,dead_letter,heartbeat_seconds)
    SELECT n.job_id,n.queue,n.data||jsonb_build_object('workKey',n.key),q.expire_seconds,q.deletion_seconds,
      now()+q.retention_seconds*interval '1 second',q.retry_limit,q.retry_delay,q.retry_backoff,q.retry_delay_max,
      q.policy,q.dead_letter,q.heartbeat_seconds
    FROM repair_new_jobs n JOIN ${quoteSchema(schema)}.queue q ON q.name=n.queue`);
  const expected = Number((await client.query('SELECT count(*) FROM repair_new_jobs')).rows[0].count);
  if (inserted.rowCount !== expected) throw new Error('Recovered work did not receive every queue delivery.');
  await client.query(`UPDATE crawl_work w SET output=COALESCE(output,'{}'::jsonb)||'{"handoffRepaired":true}'::jsonb,
    updated_at=NOW() FROM repair_handoffs h WHERE w.queue='profile' AND w.key=h.pid`);
  return { profiles: rows.length, jobs: expected };
}

export async function applyProfileRepair(client: PoolClient, schema: string) {
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='60s'");
    await client.query(`LOCK TABLE profiles, crawl_work, ${quoteSchema(schema)}.job, ${quoteSchema(schema)}.queue IN SHARE ROW EXCLUSIVE MODE`);
    const constraint = await client.query(`SELECT 1 FROM pg_constraint WHERE conrelid='crawl_work'::regclass
      AND conname='crawl_work_state_check' AND pg_get_constraintdef(oid) LIKE '%superseded%'`);
    if (!constraint.rowCount) throw new Error('Apply migration 003-profile-deduplication.sql before repair.');
    const before = await inspectProfileRepair(client, schema);
    const blockers = repairBlockers(before);
    if (blockers.length) throw new Error('Repair blocked: ' + blockers.join(', '));
    if (!repairRemaining(before)) { await client.query('COMMIT'); return { before, after: before, changed: false }; }

    await client.query(`CREATE TEMP TABLE repair_work ON COMMIT DROP AS WITH ${sources(schema)} SELECT * FROM work_ids;
      CREATE INDEX ON repair_work(pid); CREATE INDEX ON repair_work(job_id);
      CREATE TEMP TABLE repair_live ON COMMIT DROP AS WITH ${sources(schema)} SELECT * FROM live;
      CREATE INDEX ON repair_live(pid); CREATE INDEX ON repair_live(id);
      CREATE TEMP TABLE repair_handoffs ON COMMIT DROP AS WITH ${sources(schema)} SELECT * FROM missing_handoffs;
      CREATE TEMP TABLE repair_terminal ON COMMIT DROP AS WITH ${sources(schema)} SELECT * FROM terminal_suppressions;
      CREATE TEMP TABLE repair_profiles ON COMMIT DROP AS SELECT profile_id,md5(row_to_json(p)::text) digest FROM profiles p;
      CREATE TEMP TABLE repair_discovery ON COMMIT DROP AS SELECT key,md5(row_to_json(w)::text) digest FROM crawl_work w WHERE queue='discovery';
      CREATE TEMP TABLE repair_discovery_jobs ON COMMIT DROP AS SELECT id,md5(row_to_json(j)::text) digest FROM ${quoteSchema(schema)}.job j WHERE name='discovery'`);
    await client.query(`CREATE TEMP TABLE repair_groups ON COMMIT DROP AS
      WITH identities AS (SELECT pid FROM repair_work WHERE pid IS NOT NULL UNION SELECT pid FROM repair_live UNION SELECT profile_id::text FROM profiles),
      choices AS (SELECT DISTINCT ON(pid) pid,id,start_after,retry_limit,retry_count FROM repair_live
        ORDER BY pid,(work_key=pid) DESC NULLS LAST,created_on,id),
      history AS (SELECT DISTINCT ON(pid) pid,key,job_id,state FROM repair_work WHERE state<>'superseded'
        ORDER BY pid,(key=pid) DESC,(state='completed') DESC,updated_at DESC,job_id),
      waits AS (SELECT pid,max(GREATEST(start_after, CASE WHEN last_error->>'scope'='job' AND last_error->>'code'='RATE_LIMITED'
          THEN (last_error->>'deferredUntil')::timestamptz END)) deadline,
        min(GREATEST(0,retry_limit-retry_count)) remaining FROM repair_live GROUP BY pid)
      SELECT i.pid,p.profile_id IS NOT NULL saved,
        CASE WHEN p.profile_id IS NULL AND terminal.job_id IS NULL THEN c.id END keeper,
        COALESCE(canonical.job_id,terminal.job_id,CASE WHEN p.profile_id IS NULL THEN cw.job_id END,h.job_id,gen_random_uuid()) source_job,
        canonical.key canonical_key, waits.deadline,waits.remaining,terminal.job_id failed_source
      FROM identities i LEFT JOIN profiles p ON p.profile_id::text=i.pid
      LEFT JOIN repair_work canonical ON canonical.key=i.pid
      LEFT JOIN choices c ON c.pid=i.pid LEFT JOIN repair_work cw ON cw.job_id=c.id
      LEFT JOIN history h ON h.pid=i.pid LEFT JOIN waits ON waits.pid=i.pid LEFT JOIN repair_terminal terminal ON terminal.pid=i.pid;
      CREATE UNIQUE INDEX ON repair_groups(pid)`);

    // A raw keeper owns no work row yet; its UUID must become the canonical UUID.
    await client.query(`UPDATE repair_groups SET source_job=keeper WHERE NOT saved AND keeper IS NOT NULL AND canonical_key IS NULL
      AND NOT EXISTS(SELECT 1 FROM repair_work w WHERE w.job_id=repair_groups.keeper)`);
    const canceled = await client.query(`UPDATE ${quoteSchema(schema)}.job j SET state='cancelled',completed_on=NOW()
      FROM repair_live l JOIN repair_groups g ON g.pid=l.pid
      WHERE j.name='profile' AND j.id=l.id AND j.state IN ('created','retry') AND (g.saved OR g.failed_source IS NOT NULL OR j.id<>g.keeper)`);
    if (canceled.rowCount !== before.savedJobs + before.extraUnsaved + before.failedProfilesToPreserve) throw new Error('Cancellation count differs from the checked identity groups.');

    const adopted = await client.query(`UPDATE crawl_work w SET key=g.pid,updated_at=NOW(),
      data=w.data||jsonb_build_object('profileId',g.pid::bigint),
      output=COALESCE(w.output,'{}'::jsonb)||jsonb_build_object('dedup',jsonb_build_object('previousKey',w.key,'canonicalKey',g.pid,'version',1))
      FROM repair_groups g WHERE w.queue='profile' AND w.job_id=g.source_job AND g.canonical_key IS NULL AND w.key<>g.pid`);
    const created = await client.query(`INSERT INTO crawl_work (queue,key,data,job_id,state,output)
      SELECT 'profile',g.pid,COALESCE(l.data,'{}'::jsonb)-'workKey'||jsonb_build_object('profileId',g.pid::bigint),g.source_job,
        CASE WHEN g.saved THEN 'completed' ELSE 'pending' END,
        CASE WHEN g.saved THEN jsonb_build_object('profileId',g.pid::bigint,'reason','adopted_existing') END
      FROM repair_groups g LEFT JOIN repair_live l ON l.id=g.keeper
      WHERE NOT EXISTS (SELECT 1 FROM crawl_work w WHERE w.queue='profile' AND w.key=g.pid)`);
    await client.query(`UPDATE crawl_work w SET state='completed',updated_at=NOW(),
      output=COALESCE(w.output,'{}'::jsonb)||jsonb_build_object('profileId',g.pid::bigint,'reason','already_saved')
      FROM repair_groups g WHERE w.queue='profile' AND w.key=g.pid AND g.saved AND w.state<>'completed'`);
    await client.query(`UPDATE crawl_work w SET state='failed',last_error=failed.last_error,updated_at=NOW(),
      output=COALESCE(w.output,'{}'::jsonb)||jsonb_build_object('dedup',jsonb_build_object(
        'canonicalKey',g.pid,'previousState',w.state,'reason','preserved_terminal_failure','sourceJobId',g.failed_source,'version',1))
      FROM repair_groups g JOIN repair_work failed ON failed.job_id=g.failed_source
      WHERE w.queue='profile' AND w.key=g.pid AND g.failed_source IS NOT NULL`);
    const superseded = await client.query(`UPDATE crawl_work w SET state='superseded',updated_at=NOW(),
      output=COALESCE(w.output,'{}'::jsonb)||jsonb_build_object('dedup',jsonb_build_object(
        'canonicalKey',g.pid,'previousState',w.state,'reason','duplicate','version',1))
      FROM repair_work old JOIN repair_groups g ON old.pid=g.pid
      WHERE w.queue='profile' AND w.job_id=old.job_id AND w.key<>g.pid AND w.state<>'superseded'`);
    await client.query(`INSERT INTO crawl_work(queue,key,data,job_id,state,output)
      SELECT 'profile','job:'||l.id,l.data,l.id,'superseded',jsonb_build_object('dedup',jsonb_build_object(
        'canonicalKey',g.pid,'previousState','untracked','reason','duplicate','version',1))
      FROM repair_live l JOIN repair_groups g ON g.pid=l.pid
      WHERE (g.saved OR g.failed_source IS NOT NULL OR l.id<>g.keeper) AND NOT EXISTS(SELECT 1 FROM crawl_work w WHERE w.job_id=l.id)`);
    const normalized = await client.query(`UPDATE ${quoteSchema(schema)}.job j SET
      data=j.data||jsonb_build_object('workKey',g.pid),start_after=GREATEST(j.start_after,g.deadline),
      keep_until=GREATEST(j.keep_until,g.deadline+(j.keep_until-j.start_after)),retry_limit=j.retry_count+g.remaining
      FROM repair_groups g WHERE j.name='profile' AND j.id=g.keeper AND
        (j.data->>'workKey' IS DISTINCT FROM g.pid OR j.start_after<g.deadline OR j.retry_limit<>j.retry_count+g.remaining)`);
    const recovered = await recoverHandoffs(client, schema);
    const after = await inspectProfileRepair(client, schema);
    if (repairBlockers(after).length || repairRemaining(after)) throw new Error('Post-repair invariants failed.');
    const { rows: [preserved] } = await client.query(`SELECT
      (SELECT count(*) FROM repair_groups g LEFT JOIN crawl_work w ON w.queue='profile' AND w.key=g.pid
        LEFT JOIN ${quoteSchema(schema)}.job j ON j.name='profile' AND j.id=w.job_id
        WHERE NOT g.saved AND g.keeper IS NOT NULL AND (w.state IS DISTINCT FROM 'pending' OR j.state NOT IN ('created','retry') OR j.id IS NULL))::int lost,
      (SELECT count(*) FROM repair_profiles old FULL JOIN profiles p USING(profile_id)
        WHERE old.digest IS DISTINCT FROM md5(row_to_json(p)::text))::int profiles_changed,
      (SELECT count(*) FROM repair_discovery old LEFT JOIN crawl_work w ON w.queue='discovery' AND w.key=old.key
        WHERE old.digest IS DISTINCT FROM md5(row_to_json(w)::text))::int lists_changed,
      (SELECT count(*) FROM repair_discovery_jobs old LEFT JOIN ${quoteSchema(schema)}.job j ON j.name='discovery' AND j.id=old.id
        WHERE old.digest IS DISTINCT FROM md5(row_to_json(j)::text))::int list_jobs_changed`);
    if (Object.values(preserved).some(value => value !== 0)) throw new Error('Repair would change preserved data or lose unfinished work.');
    await client.query('COMMIT');
    return { before, after, changed: true, canceled: canceled.rowCount, adopted: adopted.rowCount,
      created: created.rowCount, superseded: superseded.rowCount, normalized: normalized.rowCount, recovered, preserved };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}
