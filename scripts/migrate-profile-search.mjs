import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';

// Use the writer connection, never the API's SELECT-only login.
const database = new Pool({
  connectionString: process.env.DATABASE_URL ?? 'postgres://substack:substack@localhost:5432/substack',
  max: 1,
  connectionTimeoutMillis: 5_000,
});
try {
  await database.query(await readFile(new URL('../migrations/002-profile-search.sql', import.meta.url), 'utf8'));
  console.log('Profile search migration complete. Existing profiles are indexed; future saves update automatically.');
} catch (error) {
  console.error(`Profile search migration failed (${error.code ?? 'unknown'}). Check database access and retry when profiles is not locked.`);
  process.exitCode = 1;
} finally {
  await database.end();
}
