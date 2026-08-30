import { boss, database } from './database.js';
import { startProfileFeature } from './features/profile/index.js';

let stopping = false;

async function stop() {
  if (stopping) return;
  stopping = true;
  await boss.stop();
  await database.end();
}

try {
  await boss.start();
  await startProfileFeature();
  console.log('Profile worker started. Waiting for jobs.');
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
