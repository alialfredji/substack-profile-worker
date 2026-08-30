import { boss, database } from '../../database.js';
import { reconcileWork, replayWork } from '../../work.js';
import { initializeFeatures } from '../profile/index.js';
import { backfillDiscovery } from './index.js';

try {
  const [command, queue, key] = process.argv.slice(2);
  if (!['status', 'pause', 'resume', 'replay', 'backfill', 'reconcile'].includes(command ?? '')) {
    throw new Error('Usage: npm run discovery -- status|pause|resume|backfill|reconcile|replay <profile|discovery> <key>');
  }
  await boss.start();
  await initializeFeatures();
  if (command === 'pause' || command === 'resume') {
    await database.query('UPDATE crawl_control SET discovery_paused = $1 WHERE id', [command === 'pause']);
    console.log(command === 'pause' ? 'Discovery paused. In-flight work may finish; profile processing continues.' : 'Discovery resumed. Deferred jobs wake within one minute.');
  } else if (command === 'replay') {
    if ((queue !== 'profile' && queue !== 'discovery') || !key) throw new Error('Replay requires queue and key from crawl_work.');
    console.log(await replayWork(queue, key));
  } else if (command === 'backfill') {
    console.log(JSON.stringify({ queued: await backfillDiscovery() }));
  } else if (command === 'reconcile') {
    await reconcileWork();
    console.log('Checked up to 100 pending work records.');
  } else {
    const counts = await database.query('SELECT queue, state, count(*) FROM crawl_work GROUP BY queue, state ORDER BY queue, state');
    const control = await database.query('SELECT discovery_paused, blocked_until, rate_limit_count FROM crawl_control WHERE id');
    const failures = await database.query(`SELECT queue, key, job_id, attempts, last_error FROM crawl_work
      WHERE state = 'failed' ORDER BY updated_at DESC LIMIT 20`);
    console.log(JSON.stringify({ control: control.rows[0], counts: counts.rows, failures: failures.rows }, null, 2));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Discovery command failed.');
  process.exitCode = 1;
} finally {
  await boss.stop();
  await database.end();
}
