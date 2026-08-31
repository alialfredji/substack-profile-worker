import {
  SubstackHttpError,
  SubstackParseError,
  SubstackTimeoutError,
  SubstackValidationError,
} from '@alialf/substack-api';
import type { JobResult } from 'pg-boss';
import type { PoolClient } from 'pg';
import { boss, database, transaction } from '../../database.js';
import { substack } from '../../substack.js';
import { completeWork, Deferred, lockWork, runTrackedJob, skippedResult, type WorkJob } from '../../work.js';
import { enqueueDiscovery } from '../discovery/queue.js';
import { enqueueProfile, normalizeUsername, profileInput, profileQueue, type ProfileJob } from './queue.js';
import type { Profile } from './db.js';
import { lockProfileIdentity, savedProfile, supersedeProfileWork } from './work.js';

type ProfileClient = Pick<typeof substack, 'profiles'>;
type Stage = 'input' | 'fetch' | 'save' | 'enqueue';

export async function processProfile(
  data: unknown,
  signal?: AbortSignal,
  client: ProfileClient = substack,
): Promise<Profile> {
  const { username, profileId } = profileInput(data);
  let payload;
  try {
    payload = username
      ? await client.profiles.getByHandle(username, { signal, cookie: null })
      : await client.profiles.getByUserId(profileId!, { signal, cookie: null });
  } catch (error) {
    if (!username || profileId === undefined || !(error instanceof SubstackHttpError) || error.status !== 404) throw error;
    payload = await client.profiles.getByUserId(profileId, { signal, cookie: null });
  }
  if (!Number.isSafeInteger(payload.id) || payload.id <= 0
    || (profileId !== undefined && payload.id !== profileId)
    || !payload.handle || typeof payload.name !== 'string'
    || (payload.subscriberCountNumber != null
      && (!Number.isSafeInteger(payload.subscriberCountNumber) || payload.subscriberCountNumber < 0))) {
    throw new SubstackValidationError(`/profiles/${username}`, ['Invalid profile identity or numeric subscriber count.'], null);
  }
  return {
    profileId: payload.id,
    username: payload.handle.toLowerCase(),
    fullName: payload.name,
    subscriberCount: payload.subscriberCountNumber ?? null,
    description: payload.bio ?? null,
    payload,
  };
}

export async function saveProfile(profile: Profile, client: Pick<PoolClient, 'query'> = database): Promise<void> {
  await client.query({
    text: `INSERT INTO profiles (profile_id, username, full_name, subscriber_count, description, payload)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (profile_id) DO UPDATE SET
        username = EXCLUDED.username,
        full_name = EXCLUDED.full_name,
        subscriber_count = EXCLUDED.subscriber_count,
        description = EXCLUDED.description,
        payload = EXCLUDED.payload,
        updated_at = NOW()`,
    values: [profile.profileId, profile.username, profile.fullName,
      profile.subscriberCount, profile.description, JSON.stringify(profile.payload)],
  });
}

export function subscriptionAuthors(profile: Profile): ProfileJob[] {
  const subscriptions = profile.payload.subscriptions;
  if (!Array.isArray(subscriptions) || subscriptions.length === 0) return [];

  const authors = new Map<number, ProfileJob>();
  for (const subscription of subscriptions) {
    const author = subscription.publication.author;
    if (!author || typeof author !== 'object' || !('id' in author)) continue;
    const { id } = author;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || id === profile.profileId) continue;
    // The SDK preserves this nested author but does not validate its shape.
    let username: string | undefined;
    try { username = normalizeUsername('handle' in author ? author.handle : undefined); } catch { /* Resolve by ID. */ }
    authors.set(id, { ...(username ? { username } : {}), profileId: id });
  }
  return [...authors.values()].sort((a, b) => a.profileId! - b.profileId!);
}

export async function enqueueSubscriptionAuthors(profile: Profile, signal?: AbortSignal, client?: PoolClient): Promise<void> {
  for (const author of subscriptionAuthors(profile)) {
    signal?.throwIfAborted();
    await enqueueProfile(author, client);
  }
}

export async function commitProfile(profile: Profile, job: WorkJob) {
  return transaction(async client => {
    const key = String(profile.profileId);
    await lockProfileIdentity(client, key);
    if (!await lockWork(client, job)) return false;
    const { rows: [work] } = await client.query('SELECT key, data FROM crawl_work WHERE job_id = $1', [job.id]);
    const input = profileInput(work.data);
    if (input.profileId !== undefined && input.profileId !== profile.profileId) throw new Error('Profile identity changed before commit.');
    if (work.key !== key) {
      const canonical = await client.query("SELECT job_id FROM crawl_work WHERE queue = 'profile' AND key = $1 FOR UPDATE", [key]);
      if (canonical.rowCount) {
        await supersedeProfileWork(client, job.id, key);
        job.skipReason = 'duplicate';
        return false;
      }
      await client.query(`UPDATE crawl_work SET key = $2, data = $3,
        output = COALESCE(output, '{}'::jsonb) || jsonb_build_object('dedup',
          jsonb_build_object('previousKey', key, 'canonicalKey', $2::text, 'version', 1))
        WHERE job_id = $1`, [job.id, key, JSON.stringify({ ...input, profileId: profile.profileId })]);
    }
    if (!input.refresh && await savedProfile(client, { profileId: profile.profileId }) !== undefined) {
      await completeWork(client, job, { profileId: profile.profileId, skipped: true, reason: 'already_saved' });
      job.skipReason = 'already_saved';
      return false;
    }
    await saveProfile(profile, client);
    await enqueueDiscovery(client, profile.profileId);
    await enqueueSubscriptionAuthors(profile, job.signal, client);
    await completeWork(client, job, { profileId: profile.profileId, saved: true });
    return true;
  }, job.signal);
}

export function profileFailure(error: unknown, stage: Stage) {
  let code = 'UNEXPECTED_ERROR';
  let message = 'Unexpected profile processing error.';
  let retryable = false;
  let action = 'Inspect the worker implementation before re-enqueuing.';
  let httpStatus: number | null = null;

  if (stage === 'input') {
    code = 'INVALID_USERNAME';
    message = 'Queue item does not contain a valid Substack handle, profile URL, or numeric ID.';
    action = 'Correct username and enqueue a new job.';
  } else if (error instanceof SubstackHttpError) {
    httpStatus = error.status;
    code = `HTTP_${error.status}`;
    message = `Substack returned HTTP ${error.status}.`;
    retryable = [408, 425, 429].includes(error.status) || error.status >= 500;
    action = error.status === 404 ? 'Check whether the profile exists or its handle changed.'
      : [401, 403].includes(error.status) ? 'Check upstream access restrictions; do not repeatedly retry.'
      : retryable ? 'HTTP retries exhausted. The queue will retry while attempts remain; re-enqueue after the retry limit is exhausted.'
      : 'Check the request and upstream API before re-enqueuing.';
  } else if (error instanceof SubstackValidationError || error instanceof SubstackParseError) {
    code = error instanceof SubstackValidationError ? 'INVALID_PROFILE_RESPONSE' : 'INVALID_JSON_RESPONSE';
    message = 'Substack returned an unexpected profile response.';
    action = 'Check for an API/schema change and update the mapping or SDK before re-enqueuing.';
  } else if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    code = 'JOB_INTERRUPTED';
    message = 'Profile processing was interrupted by shutdown or job expiration.';
    retryable = true;
    action = 'Check worker availability and job timeout; the queue retries while attempts remain.';
  } else if (stage === 'save' || stage === 'enqueue'
    || (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string')) {
    const dbCode = error && typeof error === 'object' && 'code' in error
      && typeof error.code === 'string' ? error.code : '';
    code = dbCode ? `DB_${dbCode}` : 'DATABASE_ERROR';
    message = 'Could not commit the profile/Discovery handoff in PostgreSQL.';
    retryable = /^08/.test(dbCode)
      || ['40001', '40P01', '53300', '57014', '57P01', '57P02', '57P03', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE'].includes(dbCode)
      || (error instanceof Error && /timeout|connection terminated/i.test(error.message));
    action = dbCode === '23505' ? 'Inspect the conflicting profile ID/username; resolve it before re-enqueuing.'
      : retryable ? 'Check database availability; the queue retries this failure while attempts remain.'
      : 'Check the profiles table, queue configuration, permissions, and database schema before re-enqueuing.';
  } else if (error instanceof SubstackTimeoutError) {
    code = 'UPSTREAM_TIMEOUT';
    message = 'Substack did not respond within the request timeout.';
    retryable = true;
    action = 'HTTP retries exhausted. The queue will retry while attempts remain; re-enqueue after the retry limit is exhausted.';
  } else if (error instanceof TypeError) {
    code = 'NETWORK_ERROR';
    message = 'Could not fetch the profile from Substack.';
    retryable = true;
    action = 'HTTP retries exhausted. The queue will retry while attempts remain; re-enqueue after the retry limit is exhausted.';
  }

  // Never persist SDK error bodies, cookies, raw SQL errors, or response payloads.
  const issues = error instanceof SubstackValidationError ? error.issues.slice(0, 5) : undefined;
  return { code, message, stage, httpStatus, retryable, action, issues };
}

export async function handleProfileJob(
  job: WorkJob,
  process = processProfile,
  commit = commitProfile,
): Promise<JobResult> {
  let stage: Stage = 'input';
  let username: string | null = null;
  try {
    const input = profileInput(job.data);
    username = input.username ?? null;
    stage = 'fetch';
    const profile = await process(input, job.signal);
    job.signal?.throwIfAborted();
    stage = 'save';
    if (!await commit(profile, job)) {
      console.log(JSON.stringify({ event: 'profile.skipped', jobId: job.id, reason: job.skipReason ?? 'stale_work' }));
      return skippedResult(job);
    }
    const output = { jobId: job.id, username: profile.username, profileId: profile.profileId, saved: true };
    console.log(JSON.stringify({ event: 'profile.saved', ...output }));
    return { id: job.id, status: 'completed', output };
  } catch (error) {
    if (error instanceof Deferred) throw error;
    const failure = profileFailure(error, stage);
    const automaticRetry = failure.retryable;
    const output = {
      jobId: job.id, username, attempt: job.retryCount + 1,
      ...failure,
      saved: false,
      willRetry: automaticRetry && job.retryCount < job.retryLimit,
      failedAt: new Date().toISOString(),
    };
    console.error(JSON.stringify({ event: 'profile.failed', ...output }));
    // deadletter means terminal failure even without a separate dead-letter queue.
    return { id: job.id, status: automaticRetry ? 'failed' : 'deadletter', output };
  }
}

function profileQueueSetting(name: string): number {
  const value = Number(process.env[name] ?? '1');
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return value;
}

export async function startProfileWorker() {
  await boss.work(profileQueue,
    {
      batchSize: profileQueueSetting('PROFILE_QUEUE_BATCH_SIZE'),
      localConcurrency: profileQueueSetting('PROFILE_QUEUE_LOCAL_CONCURRENCY'),
      includeMetadata: true,
      perJobResults: true,
    },
    async (jobs) => {
      const results: JobResult[] = [];
      for (const job of jobs) results.push(await runTrackedJob(profileQueue, job, handleProfileJob));
      return results;
    });
}
