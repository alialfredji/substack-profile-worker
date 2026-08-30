import { PgBoss } from 'pg-boss';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';

const connectionString = process.env.DATABASE_URL
  ?? 'postgres://substack:substack@localhost:5432/substack';

export const database = new Pool({ connectionString, connectionTimeoutMillis: 10_000,
  query_timeout: 15_000, statement_timeout: 15_000 });
export const queueSchema = process.env.QUEUE_SCHEMA ?? 'pgboss';
export const boss = new PgBoss({ connectionString, schema: queueSchema,
  superviseIntervalSeconds: 5, monitorIntervalSeconds: 10,
  persistQueueStats: true, queueStatRetentionDays: 7,
  persistWarnings: true, warningRetentionDays: 7,
});

export function queueDb(client: PoolClient) {
  return { executeSql: (text: string, values?: unknown[]) => client.query(text, values) };
}

export async function transaction<T>(run: (client: PoolClient) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    const result = await run(client);
    signal?.throwIfAborted();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

database.on('error', (error) => console.error('Postgres error:', error));
boss.on('error', (error) => console.error('Queue error:', error));
