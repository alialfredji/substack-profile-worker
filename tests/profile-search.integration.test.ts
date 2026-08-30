import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Pool } from 'pg';
import { profileSchema } from '../src/features/profile/db.js';
import { listProfiles } from '../api/profiles.js';
import type { ProfileQuery } from '../api/contracts.js';

test('PostgreSQL search: backfill, weighted keywords, typos, publications, counts and index eligibility', {
  skip: !process.env.PROFILE_TEST_DATABASE_URL,
}, async () => {
  const schema = `search_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: process.env.PROFILE_TEST_DATABASE_URL });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const database = new Pool({ connectionString: process.env.PROFILE_TEST_DATABASE_URL, max: 1, options: `-c search_path=${schema},public` });
  const search = (q: string, options: Partial<ProfileQuery> = {}) => listProfiles(database, { page: 1, pageSize: 10, order: 'relevance', q, ...options });
  try {
    await database.query(profileSchema);
    const fixtures = [
      [1, 'alialfredji', 'Ali Alfredji', 100, 'Software builder', { followerCount: 321, publicationUsers: [
        { publication: { name: 'Modern Builder', subdomain: 'alialf', hero_text: 'Practical field notes with AI', logo_url: 'https://example.com/logo.png', secret: 'do not expose' } },
        { publication: { name: 'Second publication', subdomain: 'second', hero_text: 'Orchids and botany' } },
        { publication: { name: 'Duplicate', subdomain: 'alialf' } },
      ], subscriptions: [{ publication: { hero_text: 'unrelatedsubscription' } }] }],
      [2, 'sarahchen', 'Sarah Chen', 300, 'AI robotics café', { followerCount: 0, publicationUsers: null }],
      [3, 'robotics', 'Robotics', 0, 'A writer', { followerCount: 'invalid', publicationUsers: 'invalid' }],
      [4, 'gardener', 'Ada Green', null, 'Gardening', { publicationUsers: [{ publication: { subdomain: 'garden', hero_text: 'Robotics for plants' } }] }],
    ];
    for (const values of fixtures) await database.query(`INSERT INTO profiles(profile_id, username, full_name, subscriber_count, description, payload) VALUES ($1,$2,$3,$4,$5,$6)`, values);
    const migration = await readFile(new URL('../migrations/002-profile-search.sql', import.meta.url), 'utf8');
    await database.query(migration);
    await database.query(migration); // Re-running must preserve data and indexes.
    assert.equal((await search('@ALIALFREDJI')).profiles[0]?.id, '1');
    assert.equal((await search('alfred')).profiles[0]?.id, '1', 'handle substring');
    assert.equal((await search('alialfreji')).profiles[0]?.id, '1', 'handle typo');
    assert.equal((await search('sarahchn')).profiles[0]?.id, '2', 'name/handle typo');
    assert.deepEqual((await search('robotics')).profiles.map(p => p.id), ['3', '2', '4'], 'name > bio > publication');
    assert.equal((await search('AI')).total, 2, 'two-letter keywords, not fuzzy noise');
    assert.equal((await search('AI field')).profiles[0]?.id, '1', 'all words required across publication text');
    assert.equal((await search('software orchids')).profiles[0]?.id, '1', 'terms across profile and second publication');
    assert.equal((await search('modern bui')).profiles[0]?.id, '1', 'publication name and prefix');
    assert.equal((await search('café')).profiles[0]?.id, '2', 'Unicode keyword');
    assert.equal((await search('unrelatedsubscription')).total, 0);
    assert.equal((await search('robotics impossibleword')).total, 0);
    assert.equal((await search("' | ! :* % _")).total, 0, 'punctuation is not query syntax or wildcard');
    assert.equal((await search('   ')).total, 4, 'blank search preserves directory');
    assert.equal((await search('robotics', { minSubscribers: 1 })).total, 1);
    assert.deepEqual((await search('robotics', { order: 'desc' })).profiles.map(p => p.id), ['2', '3', '4']);
    const pastEnd = await search('robotics', { page: 2 });
    assert.equal(pastEnd.total, 3);
    assert.deepEqual(pastEnd.profiles, []);
    const ali = (await search('@alialfredji')).profiles[0]!;
    assert.equal(ali.followerCount, '321');
    assert.equal(ali.publications.length, 2);
    assert.equal(ali.publications[0]?.heroText, 'Practical field notes with AI');
    assert.ok(!JSON.stringify(ali).includes('do not expose'));
    assert.equal((await search('sarahchen')).profiles[0]?.followerCount, '0');
    assert.equal((await search('robotics')).profiles[0]?.followerCount, null);
    await database.query(`UPDATE profiles SET payload = payload || '{"followerCount":9007199254740993}'::jsonb, description = 'freshkeyword' WHERE profile_id = 1`);
    assert.equal((await search('freshkeyword')).profiles[0]?.followerCount, '9007199254740993');
    assert.equal((await search('software')).total, 0, 'updates remove obsolete terms');
    for (const payload of [null, [], 42, { publicationUsers: [null, {}, 'bad', { publication: null }] }, { followerCount: -1 }, { followerCount: 1.5 }]) {
      await database.query('UPDATE profiles SET payload = $1 WHERE profile_id = 3', [JSON.stringify(payload)]);
      const profile = (await search('robotics')).profiles.find(p => p.id === '3')!;
      assert.equal(profile.followerCount, null);
      assert.deepEqual(profile.publications, []);
    }
    await database.query(`INSERT INTO profiles(profile_id, username, full_name, description, payload)
      SELECT id, 'fixture' || id, 'Fixture ' || id, 'Ordinary writing', '{}'::jsonb FROM generate_series(10, 10009) id`);
    await database.query('ANALYZE profiles');
    // Force index preference to verify query predicates are indexable, not a latency benchmark.
    await database.query('SET enable_seqscan = off');
    for (const [predicate, index] of [
      ["search_document @@ to_tsquery('simple', 'orchid:*')", 'profiles_search_document_idx'],
      ["lower(username) LIKE '%alfred%'", 'profiles_username_trgm_idx'],
      ["lower(full_name) OPERATOR(public.%) 'sarahchn'", 'profiles_name_trgm_idx'],
    ]) {
      const plan = await database.query(`EXPLAIN (FORMAT JSON) SELECT profile_id FROM profiles WHERE ${predicate}`);
      assert.ok(JSON.stringify(plan.rows).includes(index!), `${index} must support the search predicate`);
    }
    await database.query('SET enable_seqscan = on');
    await database.query('SET default_transaction_read_only = on');
    assert.equal((await search('orchid')).profiles[0]?.id, '1', 'API works with read-only connections');
  } finally {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
