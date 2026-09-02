import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { createApp } from './app.js';
import { listProfiles } from './profiles.js';
import { createQueueHealthReader } from './queue-health.js';

const port = Number(process.env.API_PORT ?? '3001');
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('API_PORT must be between 1 and 65535.');
const host = process.env.API_HOST ?? '127.0.0.1';

// This process never imports or starts the worker or its queue.
const database = new Pool({
  connectionString: process.env.API_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://substack:substack@localhost:5432/substack',
  max: 5,
  connectionTimeoutMillis: 5_000,
  statement_timeout: 10_000,
  query_timeout: 12_000,
  options: '-c default_transaction_read_only=on',
});
const frontendRoot = fileURLToPath(new URL('../frontend/', import.meta.url));
const app = createApp({
  listProfiles: query => listProfiles(database, query),
  queueHealth: createQueueHealthReader(database, process.env.QUEUE_SCHEMA ?? 'pgboss'),
  frontendRoot: existsSync(`${frontendRoot}/index.html`) && !import.meta.url.endsWith('.ts') ? frontendRoot : undefined,
  logger: true,
});
database.on('error', error => app.log.error({ err: error }, 'PostgreSQL connection error'));
app.addHook('onClose', async () => database.end());
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { void app.close(); });
}
try {
  await app.listen({ port, host });
} catch (error) {
  app.log.error(error);
  await app.close();
  process.exitCode = 1;
}
