import { boss, database } from '../../database.js';
import { enqueueProfile, normalizeUsername } from './queue.js';
import { initializeFeatures } from './index.js';

const input = process.argv[2];
if (!input) {
  console.error('Usage: npm run enqueue -- {username}');
  process.exitCode = 1;
} else {
  try {
    const username = normalizeUsername(input);
    await boss.start();
    await initializeFeatures();
    console.log('Queued profile job:', await enqueueProfile({ username }), `(@${username})`);
  } catch (error) {
    console.error('Could not enqueue profile:', error instanceof Error ? error.message : 'Unknown error');
    process.exitCode = 1;
  } finally {
    await boss.stop();
    await database.end();
  }
}
