import { PgBoss } from 'pg-boss';
import { Pool } from 'pg';

const connectionString = process.env.DATABASE_URL
  ?? 'postgres://profile:profile@localhost:55432/profiles';

export const database = new Pool({ connectionString, connectionTimeoutMillis: 10_000,
  query_timeout: 15_000, statement_timeout: 15_000 });
export const boss = new PgBoss({ connectionString });

database.on('error', (error) => console.error('Postgres error:', error));
boss.on('error', (error) => console.error('Queue error:', error));
