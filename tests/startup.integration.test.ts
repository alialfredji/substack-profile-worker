import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { Pool } from 'pg';

test('startup migrates an empty schema, CLI toggles pause, and multiple processes can run without automatic backfill', {
  skip: !process.env.PROFILE_TEST_DATABASE_URL, timeout: 45_000,
}, async () => {
  const schema = 'startup_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: process.env.PROFILE_TEST_DATABASE_URL });
  await admin.query('CREATE SCHEMA ' + schema);
  const url = new URL(process.env.PROFILE_TEST_DATABASE_URL!);
  url.searchParams.set('options', '-c search_path=' + schema);
  const env = { ...process.env, DATABASE_URL: url.toString(), QUEUE_SCHEMA: schema, SUBSTACK_BASE_URL: 'http://127.0.0.1:9' };
  const launch = (file: string, args: string[] = []) => spawn(process.execPath, ['--import', 'tsx', file, ...args], {
    cwd: new URL('..', import.meta.url), env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const app = launch('src/main.ts');
  const exited = once(app, 'exit');
  let output = '';
  const ready = new Promise<void>((resolve, reject) => {
    app.stdout.on('data', chunk => { output += chunk; if (output.includes('workers started')) resolve(); });
    app.stderr.on('data', chunk => { output += chunk; });
    app.once('error', reject);
    app.once('exit', () => reject(new Error('Application exited before ready: ' + output)));
  });
  try {
    await ready;
    assert.equal((await admin.query('SELECT count(*) FROM ' + schema + '.crawl_work')).rows[0].count, '0');
    // Exercise the real worker's collection configuration, without making upstream requests.
    // Monitoring uses a strict elapsed-time comparison on a 5s supervisor tick;
    // a tick at exactly 10s can defer the next collection to 15s.
    const deadline = Date.now() + 30_000;
    let samples = 0;
    while (Date.now() < deadline) {
      samples = Number((await admin.query(`SELECT count(*) FROM ${schema}.queue_stats WHERE name IN ('profile','discovery')`)).rows[0].count);
      if (samples >= 4) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    assert.ok(samples >= 4, `both queues should receive repeated persisted samples within 30 seconds (received ${samples})`);
    await admin.query('INSERT INTO ' + schema + ".profiles (profile_id, username, payload) VALUES (1, 'existing', '{}')");
    const second = launch('src/main.ts');
    const secondExit = once(second, 'exit');
    try {
      await new Promise<void>((resolve, reject) => {
        second.stdout.on('data', chunk => { if (String(chunk).includes('workers started')) resolve(); });
        second.once('error', reject);
        second.once('exit', () => reject(new Error('Second process exited before ready')));
      });
      assert.equal((await admin.query('SELECT count(*) FROM ' + schema + '.crawl_work')).rows[0].count, '0', 'starting a worker does not enqueue all saved profiles');
    } finally {
      second.kill('SIGTERM');
      await secondExit;
    }
    for (const command of ['pause', 'resume']) {
      const cli = launch('src/features/discovery/cli.ts', [command]);
      assert.equal((await once(cli, 'exit'))[0], 0);
      assert.equal((await admin.query('SELECT discovery_paused FROM ' + schema + '.crawl_control')).rows[0].discovery_paused, command === 'pause');
    }
    app.kill('SIGTERM');
    assert.equal((await exited)[0], 0);
  } finally {
    if (app.exitCode === null && app.signalCode === null) app.kill('SIGKILL');
    await exited;
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  }
});
