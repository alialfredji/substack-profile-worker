import { boss, database } from './database.js';
import { startProfileFeature } from './features/profile/index.js';
import { discoverySubstack, substack } from './substack.js';
import { reconcileWork } from './work.js';

let stopping = false;
let maintenance: NodeJS.Timeout | undefined;
let reconciling: Promise<void> | undefined;

async function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(maintenance);
  await boss.stop();
  await reconciling;
  await Promise.all([substack.close(), discoverySubstack.close()]);
  await database.end();
}

try {
  await boss.start();
  await startProfileFeature();
  await reconcileWork();
  maintenance = setInterval(() => {
    if (!reconciling) reconciling = reconcileWork()
      .catch(() => console.error('Work reconciliation failed; check PostgreSQL.'))
      .finally(() => { reconciling = undefined; });
  }, 30_000);
  console.log('Profile and Discovery workers started. Waiting for jobs.');
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void stop().catch((error) => {
        console.error('Shutdown failed:', error);
        process.exitCode = 1;
      });
    });
  }
} catch (error) {
  console.error('Startup failed:', error);
  process.exitCode = 1;
  await stop();
}
