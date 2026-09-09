import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';

const schema = process.env.QUEUE_SCHEMA ?? 'pgboss';
if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(schema)) {
  console.error('Dashboard index migration failed: QUEUE_SCHEMA must be a PostgreSQL identifier.');
  process.exit(1);
}

const quoteIdentifier = value => `"${value.replaceAll('"', '""')}"`;
const migration = (await readFile(new URL('../migrations/004-dashboard-indexes.sql', import.meta.url), 'utf8'))
  .replaceAll('__QUEUE_SCHEMA__', quoteIdentifier(schema));
const statements = migration.split(';').map(statement => statement.trim()).filter(Boolean);
const database = new Pool({
  connectionString: process.env.DATABASE_URL ?? 'postgres://substack:substack@localhost:5432/substack',
  max: 1,
  connectionTimeoutMillis: 5_000,
});

try {
  for (const statement of statements) await database.query(statement);
  console.log('Dashboard index migration complete. Queue health and profile ordering indexes are available.');
} catch (error) {
  console.error(`Dashboard index migration failed (${error.code ?? 'unknown'}). Check database access and retry.`);
  process.exitCode = 1;
} finally {
  await database.end();
}
