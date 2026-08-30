import {
  createSubstackClient,
  SubstackHttpError,
  SubstackParseError,
  SubstackTimeoutError,
  SubstackValidationError,
} from '@alialf/substack-api';
import type { JobResult } from 'pg-boss';
import { boss, database } from '../../database.js';
import { enqueueProfile, normalizeUsername, profileQueue, profileUsername, type ProfileJob } from './queue.js';
import type { Profile } from './db.js';

// The SDK retries individual HTTP requests; pg-boss retries transient job failures.
const substack = createSubstackClient({
  retries: 3,
  timeoutMs: 15_000,
  retryMaxDelayMs: 60_000,
  concurrency: 1,
  minDelayMs: 250,
  validate: 'strict',
  debug: false,
});

type ProfileClient = Pick<typeof substack, 'profiles'>;
type Stage = 'input' | 'fetch' | 'save' | 'enqueue';

export async function processProfile(
  data: unknown,
  signal?: AbortSignal,
  client: ProfileClient = substack,
): Promise<Profile> {
  const username = profileUsername(data);
  const payload = await client.profiles.getByHandle(username, { signal, cookie: null });
  if (!Number.isSafeInteger(payload.id) || payload.id <= 0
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

export async function saveProfile(profile: Profile): Promise<void> {
  await database.query({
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

export async function enqueueSubscriptionAuthors(profile: Profile, signal?: AbortSignal): Promise<void> {
  const subscriptions = profile.payload.subscriptions;
  if (!Array.isArray(subscriptions) || subscriptions.length === 0) return;

  const authors = new Map<number, ProfileJob>();
  for (const subscription of subscriptions) {
    const author = subscription.publication.author;
    if (!author || typeof author !== 'object' || !('id' in author) || !('handle' in author)) continue;
    const { id, handle } = author;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || id === profile.profileId) continue;
    // The SDK preserves this nested author but does not validate its shape.
    let username: string;
    try { username = normalizeUsername(handle); } catch { continue; }
    authors.set(id, { username, profileId: id });
  }
  if (authors.size === 0) return;

  signal?.throwIfAborted();
  const saved = await database.query<{ profile_id: string }>(
    'SELECT profile_id FROM profiles WHERE profile_id = ANY($1::bigint[])', [[...authors.keys()]]);
  for (const row of saved.rows) authors.delete(Number(row.profile_id));
  for (const author of authors.values()) {
    signal?.throwIfAborted();
    await enqueueProfile(author);
  }
}

export function profileFailure(error: unknown, stage: Stage) {
  let code = 'UNEXPECTED_ERROR';
  let message = 'Unexpected profile processing error.';
  let retryable = false;
  let action = 'Inspect the worker implementation before re-enqueuing.';
  let httpStatus: number | null = null;

  if (stage === 'input') {
    code = 'INVALID_USERNAME';
    message = 'Queue item does not contain a valid Substack handle or profile URL.';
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
  } else if (stage === 'save' || stage === 'enqueue') {
    const dbCode = error && typeof error === 'object' && 'code' in error
      && typeof error.code === 'string' ? error.code : '';
    code = dbCode ? `DB_${dbCode}` : 'DATABASE_ERROR';
    message = stage === 'enqueue' ? 'Could not enqueue subscription authors in PostgreSQL.'
      : 'Could not save the profile to PostgreSQL.';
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
  job: { id: string; data: unknown; retryCount: number; retryLimit: number; signal?: AbortSignal },
  process = processProfile,
  save = saveProfile,
  enqueue = enqueueSubscriptionAuthors,
): Promise<JobResult> {
  let stage: Stage = 'input';
  let username: string | null = null;
  try {
    username = profileUsername(job.data);
    stage = 'fetch';
    const profile = await process({ username }, job.signal);
    job.signal?.throwIfAborted();
    stage = 'save';
    await save(profile);
    stage = 'enqueue';
    job.signal?.throwIfAborted();
    await enqueue(profile, job.signal);
    const output = { jobId: job.id, username: profile.username, profileId: profile.profileId, saved: true };
    console.log(JSON.stringify({ event: 'profile.saved', ...output }));
    return { id: job.id, status: 'completed', output };
  } catch (error) {
    const failure = profileFailure(error, stage);
    const automaticRetry = failure.retryable;
    const output = {
      jobId: job.id, username, attempt: job.retryCount + 1,
      ...failure,
      saved: stage === 'enqueue',
      willRetry: automaticRetry && job.retryCount < job.retryLimit,
      failedAt: new Date().toISOString(),
    };
    console.error(JSON.stringify({ event: 'profile.failed', ...output }));
    // deadletter means terminal failure even without a separate dead-letter queue.
    return { id: job.id, status: automaticRetry ? 'failed' : 'deadletter', output };
  }
}

export async function startProfileWorker() {
  await boss.work(profileQueue,
    { batchSize: 1, includeMetadata: true, perJobResults: true },
    async (jobs) => {
      const results: JobResult[] = [];
      for (const job of jobs) results.push(await handleProfileJob(job));
      return results;
    });
}
