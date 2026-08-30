import { SubstackValidationError } from '@alialf/substack-api';
import type { JobResult } from 'pg-boss';
import { boss, database, transaction } from '../../database.js';
import { discoverySubstack } from '../../substack.js';
import { completeWork, Deferred, lockWork, runTrackedJob, skippedResult, type WorkJob } from '../../work.js';
import { enqueueProfile, normalizeUsername, type ProfileJob } from '../profile/queue.js';
import { profileFailure } from '../profile/worker.js';
import { discoveryQueue, enqueueDiscoveryLists, lists, type DiscoveryList } from './queue.js';

export function discoveryId(data: unknown): number {
  const id = data && typeof data === 'object' && 'profileId' in data ? data.profileId : undefined;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) throw new Error('Discovery requires a numeric profile ID.');
  return id;
}

export function discoveryList(data: unknown): DiscoveryList | null {
  // Jobs queued before the split have no list and are expanded without an API call.
  if (!data || typeof data !== 'object' || !('list' in data)) return null;
  if (!lists.includes(data.list as DiscoveryList)) throw new Error('Discovery requires a valid relationship list.');
  return data.list as DiscoveryList;
}

export function discoveredProfiles(data: unknown, source: number, list: DiscoveryList): ProfileJob[] {
  const invalid = () => new SubstackValidationError('/subscriber-lists', ['Missing or malformed requested relationship list.'], null);
  if (!data || typeof data !== 'object' || !('subscriberLists' in data) || !Array.isArray(data.subscriberLists)) throw invalid();
  const found = new Map<number, ProfileJob>();
  const matching = data.subscriberLists.filter(entry => entry?.id === list);
  if (matching.length !== 1 || !Array.isArray(matching[0].groups)) throw invalid();
  for (const group of matching[0].groups) {
    if (!group || !Array.isArray(group.users)) throw invalid();
    for (const user of group.users) {
      if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) throw invalid();
      if (user.id === source) continue;
      let username: string | undefined;
      try { username = normalizeUsername(user.handle); } catch { /* Retain ID-only profiles. */ }
      found.set(user.id, { profileId: user.id, ...(username ? { username } : {}) });
    }
  }
  return [...found.values()].sort((a, b) => a.profileId! - b.profileId!);
}

export async function fetchDiscovery(profileId: number, list: DiscoveryList, signal?: AbortSignal) {
  // SDK 0.2.2's list schema requires a handle for every person. Validate the
  // discovery fields ourselves so an ID-only person can still be processed.
  return discoveredProfiles(await discoverySubstack.http.requestRaw(`/api/v1/user/${profileId}/subscriber-lists`, {
    query: { lists: list }, signal, cookie: null,
  }), profileId, list);
}

async function splitLegacyDiscovery(profileId: number, job: WorkJob) {
  const result = await transaction(async client => {
    if (!await lockWork(client, job)) return skippedResult(job);
    const queued = await enqueueDiscoveryLists(client, profileId);
    const output = { profileId, split: true, queued };
    await completeWork(client, job, output);
    return { id: job.id, status: 'completed' as const, output };
  }, job.signal);
  if (!result.output.skipped) console.log(JSON.stringify({ event: 'discovery.split', jobId: job.id, ...result.output }));
  return result;
}

export async function commitDiscovery(candidates: ProfileJob[], job: WorkJob) {
  return transaction(async client => {
    if (!await lockWork(client, job)) return false;
    for (const candidate of candidates) {
      job.signal?.throwIfAborted();
      await enqueueProfile(candidate, client);
    }
    await completeWork(client, job, { list: discoveryList(job.data), discovered: candidates.length });
    return true;
  }, job.signal);
}

export async function handleDiscoveryJob(job: WorkJob, fetch = fetchDiscovery, commit = commitDiscovery): Promise<JobResult> {
  let stage: 'input' | 'fetch' | 'enqueue' = 'input';
  let profileId: number | null = null;
  let list: DiscoveryList | null = null;
  try {
    profileId = discoveryId(job.data);
    list = discoveryList(job.data);
    if (list === null) {
      stage = 'enqueue';
      return await splitLegacyDiscovery(profileId, job);
    }
    stage = 'fetch';
    const { rows: [control] } = await database.query('SELECT discovery_paused FROM crawl_control WHERE id');
    if (control.discovery_paused) throw new Deferred(new Date(Date.now() + 60_000), 'DISCOVERY_PAUSED');
    const candidates = await fetch(profileId, list, job.signal);
    job.signal?.throwIfAborted();
    stage = 'enqueue';
    if (!await commit(candidates, job)) return skippedResult(job);
    const output = { profileId, list, discovered: candidates.length };
    console.log(JSON.stringify({ event: 'discovery.completed', jobId: job.id, ...output }));
    return { id: job.id, status: 'completed', output };
  } catch (error) {
    if (error instanceof Deferred) throw error;
    const failure = profileFailure(error, stage);
    if (stage === 'input') {
      failure.code = 'INVALID_DISCOVERY_JOB';
      failure.message = 'Discovery job requires a positive numeric profile ID and a valid relationship list.';
      failure.action = 'Correct the Discovery job before replaying.';
    } else if (error instanceof SubstackValidationError) {
      failure.code = 'INVALID_DISCOVERY_RESPONSE';
      failure.message = 'Substack returned incomplete or malformed relationship lists.';
    }
    const output = { ...failure, jobId: job.id, profileId, list, attempt: job.retryCount + 1,
      willRetry: failure.retryable && job.retryCount < job.retryLimit, failedAt: new Date().toISOString() };
    console.error(JSON.stringify({ event: 'discovery.failed', ...output }));
    return { id: job.id, status: failure.retryable ? 'failed' : 'deadletter', output };
  }
}

export async function startDiscoveryWorker() {
  await boss.work(discoveryQueue, { batchSize: 1, localConcurrency: 1, includeMetadata: true, perJobResults: true }, async jobs => {
    const results: JobResult[] = [];
    for (const job of jobs) results.push(await runTrackedJob(discoveryQueue, job, handleDiscoveryJob));
    return results;
  });
}
