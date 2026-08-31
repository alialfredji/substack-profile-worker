import { boss, database } from '../../database.js';
import { enqueueProfile, normalizeUsername } from './queue.js';
import { initializeFeatures } from './index.js';

const input = process.argv[2];
const flags = process.argv.slice(3);
if (!input || flags.some(flag => flag !== '--refresh') || flags.length > 1) {
  console.error('Usage: npm run enqueue -- {username} [--refresh]');
  process.exitCode = 1;
} else {
  try {
    const username = normalizeUsername(input);
    await boss.start();
    await initializeFeatures();
    const id = await enqueueProfile({ username, ...(flags.includes('--refresh') ? { refresh: true } : {}) });
    console.log(id ? `Queued profile job: ${id} (@${username})` : `Already saved or reserved: @${username}`);
  } catch (error) {
    console.error('Could not enqueue profile:', error instanceof Error ? error.message : 'Unknown error');
    process.exitCode = 1;
  } finally {
    await boss.stop();
    await database.end();
  }
}
