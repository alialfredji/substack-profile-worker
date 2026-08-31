import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { boss, queueDb, transaction } from '../../database.js';
import { reserveWork } from '../../work.js';
import { lockProfileIdentity, profileWorkKey, savedProfile } from './work.js';

export const profileQueue = 'profile';

// One job represents one Substack profile.
export interface ProfileJob {
  username?: string;
  profileId?: number;
  refresh?: boolean;
}

export function profileInput(data: unknown): ProfileJob {
  if (!data || typeof data !== 'object') throw new Error('Invalid profile job.');
  const profileId = 'profileId' in data ? data.profileId : undefined;
  if (profileId !== undefined && (typeof profileId !== 'number' || !Number.isSafeInteger(profileId) || profileId <= 0)) {
    throw new Error('Profile ID must be a positive safe integer.');
  }
  const hasUsername = 'username' in data || 'profileUrl' in data;
  if (!hasUsername && profileId === undefined) throw new Error('Job requires a handle or numeric ID.');
  const refresh = 'refresh' in data ? data.refresh : undefined;
  if (refresh !== undefined && typeof refresh !== 'boolean') throw new Error('Refresh must be a boolean.');
  return { ...(hasUsername ? { username: profileUsername(data) } : {}), ...(profileId === undefined ? {} : { profileId }),
    ...(refresh ? { refresh: true } : {}) };
}

// Older queue items used profileUrl. Validate both forms at the worker boundary.
export function profileUsername(data: unknown): string {
  if (!data || typeof data !== 'object') throw new Error('Job must contain a username.');
  const input = 'username' in data ? data.username : 'profileUrl' in data ? data.profileUrl : undefined;
  return normalizeUsername(input);
}

export function normalizeUsername(input: unknown): string {
  if (typeof input !== 'string') throw new Error('Username must be a string.');
  let username = input.trim();
  if (/^https?:\/\//i.test(username)) {
    const url = new URL(username);
    const match = /^\/@([a-z0-9_-]+)\/?$/i.exec(url.pathname);
    if (!['substack.com', 'www.substack.com'].includes(url.hostname)
      || url.username || url.password || url.port || !match) {
      throw new Error('Use a Substack profile URL such as https://substack.com/@alialfredji.');
    }
    username = match[1]!;
  }
  username = username.replace(/^@/, '').toLowerCase();
  if (!/^[a-z0-9_-]+$/.test(username)) {
    throw new Error('Use a handle, @handle, or https://substack.com/@handle.');
  }
  return username;
}

export const profileQueueOptions = {
  retryLimit: 2,
  retryDelay: 30,
  retryBackoff: true,
  retryDelayMax: 300,
  expireInSeconds: 300,
  deleteAfterSeconds: 30 * 24 * 60 * 60,
};

export async function createProfileQueue() {
  await boss.createQueue(profileQueue, profileQueueOptions);
  // createQueue does not change settings on a queue that already exists.
  await boss.updateQueue(profileQueue, profileQueueOptions);
}

export function enqueueProfile(job: ProfileJob, client?: PoolClient): Promise<string | null> {
  const input = profileInput(job);
  const enqueue = async (tx: PoolClient) => {
    const saved = await savedProfile(tx, input);
    if (saved !== undefined) {
      if (!input.refresh) return null;
      input.profileId = saved;
    }
    const key = profileWorkKey(input);
    if (input.refresh) {
      await lockProfileIdentity(tx, key);
      const id = await reserveWork(tx, profileQueue, key, input);
      if (id) return id;
      const { rows: [work] } = await tx.query("SELECT * FROM crawl_work WHERE queue = 'profile' AND key = $1 FOR UPDATE", [key]);
      if (work.state === 'pending') return null;
      if (work.state === 'superseded') throw new Error('Use the canonical profile ID/handle to refresh superseded work.');
      const jobId = randomUUID();
      await boss.send(profileQueue, { ...input, workKey: key }, { id: jobId, db: queueDb(tx) });
      await tx.query(`UPDATE crawl_work SET data = $2, job_id = $3, state = 'pending', output = NULL,
        updated_at = NOW() WHERE queue = 'profile' AND key = $1`, [key, JSON.stringify(input), jobId]);
      return jobId;
    }
    return reserveWork(tx, profileQueue, key, input);
  };
  return client ? enqueue(client) : transaction(enqueue);
}
