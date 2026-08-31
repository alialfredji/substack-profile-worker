import { database, queueSchema } from '../../database.js';
import { Pool } from 'pg';
import { applyProfileRepair, inspectProfileRepair, repairBlockers, repairRemaining } from './repair.js';

const [command, ...flags] = process.argv.slice(2);
// Offline scans have a separate budget from the worker's 15-second queries.
const repairDatabase = new Pool({ ...database.options, query_timeout: 65_000, statement_timeout: 60_000 });
try {
  if (!['check', 'apply', 'verify'].includes(command ?? '') || flags.some(f => f !== '--workers-stopped' && f !== '--backup-verified')) {
    throw new Error('Usage: npm run repair:profiles -- check|verify|apply [--workers-stopped --backup-verified]');
  }
  if (command === 'apply' && (!flags.includes('--workers-stopped') || !flags.includes('--backup-verified'))) {
    throw new Error('Apply requires --workers-stopped --backup-verified after stopping all consumers/producers and restore-testing a backup.');
  }
  const client = await repairDatabase.connect();
  try {
    if (command === 'apply') console.log(JSON.stringify(await applyProfileRepair(client, queueSchema), null, 2));
    else {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout='60s'");
      const report = await inspectProfileRepair(client, queueSchema);
      await client.query('COMMIT');
      const blockers = repairBlockers(report);
      console.log(JSON.stringify({ ...report, blockers, clean: blockers.length === 0 && repairRemaining(report) === 0 }, null, 2));
      if (command === 'verify' && (blockers.length || repairRemaining(report))) process.exitCode = 1;
    }
  } finally { client.release(); }
} catch (error) {
  console.error(error instanceof Error && !('code' in error) ? error.message : 'Database repair failed; inspect connection, schema, locks and timeouts. No partial repair was committed.');
  process.exitCode = 1;
} finally { await Promise.all([repairDatabase.end(), database.end()]); }
