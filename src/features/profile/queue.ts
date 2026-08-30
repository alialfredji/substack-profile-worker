import { boss } from '../../database.js';

export const profileQueue = 'profile';

// One job represents one Substack profile.
export interface ProfileJob {
  username: string;
  profileId?: number;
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

export function enqueueProfile(job: ProfileJob) {
  const username = profileUsername(job);
  const { profileId } = job;
  if (profileId !== undefined && (!Number.isSafeInteger(profileId) || profileId <= 0)) {
    throw new Error('Profile ID must be a positive safe integer.');
  }
  if (profileId === undefined) return boss.send(profileQueue, { username });

  // Encode the safe-integer profile ID in a UUID reserved for discovery jobs.
  // pg-boss deduplicates by job ID while retained; manual jobs still get random IDs.
  const hex = profileId.toString(16).padStart(14, '0');
  const id = `00000000-0000-8000-80${hex.slice(0, 2)}-${hex.slice(2)}`;
  return boss.send(profileQueue, { username, profileId }, { id });
}
