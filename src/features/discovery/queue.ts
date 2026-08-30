import type { PoolClient } from 'pg';
import { boss } from '../../database.js';
import { reserveWork } from '../../work.js';
import { profileQueueOptions } from '../profile/queue.js';

export const discoveryQueue = 'discovery';
export const lists = ['subscribers', 'followers', 'following'] as const;
export type DiscoveryList = typeof lists[number];
export async function createDiscoveryQueue() {
  await boss.createQueue(discoveryQueue, profileQueueOptions);
  await boss.updateQueue(discoveryQueue, profileQueueOptions);
}
export async function enqueueDiscoveryLists(client: PoolClient, profileId: number) {
  let queued = 0;
  for (const list of lists) {
    if (await reserveWork(client, discoveryQueue, `${profileId}:${list}`, { profileId, list })) queued++;
  }
  return queued;
}

export async function enqueueDiscovery(client: PoolClient, profileId: number) {
  // Preserve completed legacy crawls; pending/failed combined jobs split on delivery/replay.
  const legacy = await client.query('SELECT 1 FROM crawl_work WHERE queue = $1 AND key = $2',
    [discoveryQueue, String(profileId)]);
  if (legacy.rowCount) return 0;
  return enqueueDiscoveryLists(client, profileId);
}
