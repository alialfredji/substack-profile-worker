import { readFile } from 'node:fs/promises';
import { database, transaction } from '../../database.js';
import { releaseLegacyCooldown } from '../../work.js';
import { createDiscoveryQueue, enqueueDiscovery } from './queue.js';
import { startDiscoveryWorker } from './worker.js';

export async function initializeDiscovery() {
  await database.query(await readFile(new URL('../../../migrations/001-discovery.sql', import.meta.url), 'utf8'));
  await database.query(await readFile(new URL('../../../migrations/003-profile-deduplication.sql', import.meta.url), 'utf8'));
  await createDiscoveryQueue();
  const released = await releaseLegacyCooldown();
  if (released) console.log(JSON.stringify({ event: 'work.legacy_cooldown_released', count: released }));
}

export async function backfillDiscovery() {
  let count = 0;
  let after = '0';
  for (;;) {
    const { rows } = await database.query(`SELECT profile_id FROM profiles WHERE profile_id > $1
      ORDER BY profile_id LIMIT 100`, [after]);
    if (!rows.length) return count;
    for (const row of rows) {
      count += await transaction(client => enqueueDiscovery(client, Number(row.profile_id)));
      after = row.profile_id;
    }
  }
}

export { startDiscoveryWorker };
