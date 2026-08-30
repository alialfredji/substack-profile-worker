import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { profileSchema } from '../src/features/profile/db.js';
import { createApp } from '../api/app.js';
import { listProfiles } from '../api/profiles.js';
import type { ProfilesResponse } from '../api/contracts.js';

test('PostgreSQL API: numeric ordering, inclusive ranges, stable pages, and missing data', {
  skip: !process.env.PROFILE_TEST_DATABASE_URL,
}, async () => {
  const schema = `api_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: process.env.PROFILE_TEST_DATABASE_URL });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const database = new Pool({ connectionString: process.env.PROFILE_TEST_DATABASE_URL, options: `-c search_path=${schema}` });
  const app = createApp({ listProfiles: query => listProfiles(database, query) });
  async function get(query = '') {
    const response = await app.inject(`/api/profiles${query}`);
    assert.equal(response.statusCode, 200, response.body);
    return response.json<ProfilesResponse>();
  }
  try {
    await database.query(profileSchema);
    assert.deepEqual(await get(), { profiles: [], page: 1, pageSize: 10, total: 0, totalPages: 0 });
    const counts = [null, 0, 100, 100, 500, 1000, 1000, 2000, 9, 10, 10000, 20, 300, 499, '9007199254740993'];
    for (const [index, count] of counts.entries()) {
      await database.query(`INSERT INTO profiles(profile_id, username, full_name, subscriber_count, description, payload)
        VALUES ($1, $2, $3, $4, $5, $6)`, [index + 1, `writer${index + 1}`, index === 0 ? null : `Writer ${index + 1}`, count,
        index === 0 ? '  ' : 'A writer', { photo_url: index === 0 ? 'javascript:alert(1)' : 'https://example.com/avatar.png', secret: 'not part of API' }]);
    }
    const first = await get();
    const second = await get('?page=2');
    assert.equal(first.total, 15);
    assert.equal(first.totalPages, 2);
    assert.equal(first.profiles.length, 10);
    assert.equal(second.profiles.length, 5);
    assert.equal(first.profiles[0]?.subscriberCount, '9007199254740993', 'BIGINT must stay exact');
    const all = [...first.profiles, ...second.profiles];
    assert.equal(new Set(all.map(profile => profile.id)).size, 15);
    assert.equal(all.at(-1)?.subscriberCount, null);
    assert.equal(all.at(-1)?.name, 'writer1');
    assert.equal(all.at(-1)?.description, null);
    assert.equal(all.at(-1)?.avatarUrl, null);
    assert.equal(all[0]?.avatarUrl, 'https://example.com/avatar.png');
    assert.equal(all[0]?.profileUrl, 'https://substack.com/@writer15');
    assert.equal('payload' in all[0]!, false);
    assert.ok(!JSON.stringify(all).includes('not part of API'));
    const ascending = await get('?order=asc');
    assert.deepEqual(ascending.profiles.slice(0, 6).map(profile => profile.subscriberCount), ['0', '9', '10', '20', '100', '100']);
    assert.deepEqual(ascending.profiles.slice(4, 6).map(profile => profile.id), ['3', '4']);
    const range = await get('?minSubscribers=100&maxSubscribers=500&order=asc');
    assert.equal(range.total, 5);
    assert.deepEqual(range.profiles.map(profile => profile.subscriberCount), ['100', '100', '300', '499', '500']);
    assert.equal((await get('?minSubscribers=500&maxSubscribers=1000')).total, 3);
    assert.equal((await get('?minSubscribers=0')).total, 14, 'range filters exclude unknown counts');
    assert.equal((await get('?maxSubscribers=0')).profiles[0]?.subscriberCount, '0');
    assert.equal((await get('?minSubscribers=501&maxSubscribers=999')).total, 0);
    const pastEnd = await get('?page=10');
    assert.equal(pastEnd.total, 15);
    assert.deepEqual(pastEnd.profiles, []);

    // A zero in the normalized column need not be a publicly reported zero.
    // Publication-user visibility is unrelated to subscriber-count visibility.
    for (const [payload, visibility] of [
      [{ subscriberCount: null, subscriberCountNumber: 0, subscriberCountString: 'See subscribers', hasHiddenPublicationUsers: false }, 'hidden'],
      [{ subscriberCount: 0, subscriberCountNumber: 0, subscriberCountString: '0 subscribers', hasHiddenPublicationUsers: true }, 'public'],
      [{ subscriberCount: 0, subscriberCountString: 'See subscribers' }, 'public'],
      [{ subscriberCountNumber: 0, hasHiddenPublicationUsers: true }, 'unknown'],
      [{ subscriberCount: null }, 'unknown'],
      [{ subscriberCount: 'invalid', subscriberCountString: 'See subscribers' }, 'unknown'],
    ] as const) {
      await database.query('UPDATE profiles SET payload = $1 WHERE profile_id = 2', [payload]);
      const zero = (await get('?maxSubscribers=0')).profiles[0]!;
      assert.equal(zero.subscriberCount, '0');
      assert.equal(zero.subscriberCountVisibility, visibility);
    }

    await database.query(`INSERT INTO profiles(profile_id, username, subscriber_count, payload)
      SELECT id, 'writer' || id, id, '{}'::jsonb FROM generate_series(16, 65) AS id`);
    for (const pageSize of [10, 20, 30, 40, 50]) {
      const pages = [];
      const totalPages = Math.ceil(65 / pageSize);
      for (let page = 1; page <= totalPages; page++) {
        const result = await get(`?pageSize=${pageSize}&page=${page}&order=asc`);
        assert.equal(result.pageSize, pageSize);
        assert.equal(result.totalPages, totalPages);
        assert.equal(result.total, 65);
        assert.equal(result.profiles.length, Math.min(pageSize, 65 - (page - 1) * pageSize));
        pages.push(...result.profiles);
      }
      assert.equal(new Set(pages.map(profile => profile.id)).size, 65, 'pages must not overlap or skip profiles');
      const pastLast = await get(`?pageSize=${pageSize}&page=${totalPages + 1}`);
      assert.equal(pastLast.total, 65);
      assert.deepEqual(pastLast.profiles, []);
      const filtered = await get(`?pageSize=${pageSize}&minSubscribers=20&maxSubscribers=49&order=asc`);
      assert.equal(filtered.total, 31);
      assert.equal(filtered.profiles.length, Math.min(pageSize, 31));
      assert.equal(filtered.totalPages, Math.ceil(31 / pageSize));
    }
  } finally {
    await app.close();
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
