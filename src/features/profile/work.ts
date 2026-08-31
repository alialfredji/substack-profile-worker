import type { PoolClient } from 'pg';
import { completeWork, type WorkJob } from '../../work.js';
import { profileInput, type ProfileJob } from './queue.js';

export const profileWorkKey = (input: ProfileJob) => input.profileId === undefined
  ? `handle:${input.username}` : String(input.profileId);

// Short transaction lock only; never held while calling Substack.
export async function lockProfileIdentity(client: PoolClient, key: string) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('profile:' || $1, 0))", [key]);
}

export async function savedProfile(client: Pick<PoolClient, 'query'>, input: ProfileJob): Promise<number | undefined> {
  const result = input.profileId === undefined
    ? await client.query('SELECT profile_id FROM profiles WHERE username = $1', [input.username])
    : await client.query('SELECT profile_id FROM profiles WHERE profile_id = $1', [input.profileId]);
  return result.rows[0] ? Number(result.rows[0].profile_id) : undefined;
}

export async function supersedeProfileWork(client: PoolClient, jobId: string, canonicalKey: string) {
  await client.query(`UPDATE crawl_work SET state = 'superseded', updated_at = NOW(),
    output = COALESCE(output, '{}'::jsonb) || jsonb_build_object('dedup', jsonb_build_object(
      'canonicalKey', $2::text, 'previousState', state, 'reason', 'duplicate', 'version', 1))
    WHERE queue = 'profile' AND job_id = $1 AND state = 'pending'`, [jobId, canonicalKey]);
}

// Always operate on the current delivery ID. Never lend a stale invocation a newer ID.
export async function adoptProfileWork(client: PoolClient, job: WorkJob): Promise<boolean> {
  const { rows: [work] } = await client.query(
    "SELECT * FROM crawl_work WHERE queue = 'profile' AND job_id = $1", [job.id]);
  if (work && work.state !== 'pending') return false;
  if (!work && job.data && typeof job.data === 'object' && 'workKey' in job.data) return false;
  let input: ProfileJob;
  try { input = profileInput(work?.data ?? job.data); } catch {
    // Retain malformed legacy deliveries so the normal input failure is durable.
    if (!work) await client.query(`INSERT INTO crawl_work (queue, key, data, job_id)
      VALUES ('profile', $1, $2, $3) ON CONFLICT DO NOTHING`,
    [`job:${job.id}`, JSON.stringify(job.data ?? null), job.id]);
    return true;
  }
  // Only an explicitly reserved durable refresh can bypass saved-profile protection.
  if (!work) delete input.refresh;
  const saved = await savedProfile(client, input);
  if (input.profileId === undefined && saved !== undefined) input.profileId = saved;
  const key = profileWorkKey(input);
  await lockProfileIdentity(client, key);
  if (work) {
    const current = await client.query("SELECT 1 FROM crawl_work WHERE job_id = $1 AND state = 'pending' FOR UPDATE", [job.id]);
    if (!current.rowCount) return false;
  }
  if (work?.key !== key) {
    const { rows: [canonical] } = await client.query(
      "SELECT * FROM crawl_work WHERE queue = 'profile' AND key = $1 FOR UPDATE", [key]);
    if (canonical) {
      if (work) await supersedeProfileWork(client, job.id, key);
      job.skipReason = 'duplicate';
      return false;
    }
    if (work) {
      await client.query(`UPDATE crawl_work SET key = $2, data = $3,
        output = COALESCE(output, '{}'::jsonb) || jsonb_build_object('dedup',
          jsonb_build_object('previousKey', key, 'canonicalKey', $2::text, 'version', 1))
        WHERE job_id = $1`, [job.id, key, JSON.stringify(input)]);
    } else {
      const inserted = await client.query(`INSERT INTO crawl_work (queue, key, data, job_id)
        VALUES ('profile', $1, $2, $3) ON CONFLICT DO NOTHING RETURNING job_id`, [key, JSON.stringify(input), job.id]);
      if (!inserted.rowCount) { job.skipReason = 'duplicate'; return false; }
    }
  }
  job.data = { ...input, workKey: key };
  if (saved !== undefined && !input.refresh) {
    await completeWork(client, job, { profileId: saved, skipped: true, reason: 'already_saved' });
    job.skipReason = 'already_saved';
    return false;
  }
  return true;
}
