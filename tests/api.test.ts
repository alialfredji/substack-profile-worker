import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../api/app.js';
import type { ProfileQuery } from '../api/contracts.js';

test('API defaults, range validation, and read-only routes', async () => {
  const calls: ProfileQuery[] = [];
  const app = createApp({ listProfiles: async query => {
    calls.push(query);
    return { profiles: [], page: query.page, pageSize: 10, total: 0, totalPages: 0 };
  } });
  try {
    const response = await app.inject('/api/profiles');
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.deepEqual(calls[0], { page: 1, pageSize: 10, order: 'desc' });
    const valid = await app.inject('/api/profiles?page=2&order=asc&minSubscribers=0&maxSubscribers=500');
    assert.equal(valid.statusCode, 200);
    assert.deepEqual({ ...calls[1] }, { page: 2, pageSize: 10, order: 'asc', minSubscribers: 0, maxSubscribers: 500 });
    for (const query of ['page=0', 'page=-1', 'page=1.5', 'page=1000001', 'page=abc', 'order=DROP', 'minSubscribers=-1', 'maxSubscribers=1.5', 'minSubscribers=501&maxSubscribers=500', 'maxSubscribers=9007199254740992', 'page=1&page=2', 'limit=1000']) {
      const invalid = await app.inject(`/api/profiles?${query}`);
      assert.equal(invalid.statusCode, 400, query);
    }
    assert.equal(calls.length, 2, 'invalid queries must not reach the database');
    assert.equal((await app.inject({ method: 'POST', url: '/api/profiles' })).statusCode, 404);
    assert.equal((await app.inject('/api/missing')).statusCode, 404);
  } finally { await app.close(); }
});

test('API accepts supported page sizes and rejects invalid or duplicate sizes', async () => {
  const calls: ProfileQuery[] = [];
  const app = createApp({ listProfiles: async query => {
    calls.push(query);
    return { profiles: [], page: query.page, pageSize: query.pageSize!, total: 0, totalPages: 0 };
  } });
  try {
    for (const pageSize of [10, 20, 30, 40, 50]) {
      const response = await app.inject(`/api/profiles?page=2&pageSize=${pageSize}&order=asc&minSubscribers=100`);
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().pageSize, pageSize);
      assert.deepEqual({ ...calls.at(-1) }, { page: 2, pageSize, order: 'asc', minSubscribers: 100 });
    }
    for (const query of ['pageSize=0', 'pageSize=-10', 'pageSize=15', 'pageSize=10.5', 'pageSize=60', 'pageSize=abc', 'pageSize=', 'pageSize=10&pageSize=20']) {
      assert.equal((await app.inject(`/api/profiles?${query}`)).statusCode, 400, query);
    }
    assert.equal(calls.length, 5, 'invalid sizes must not reach the database');
  } finally { await app.close(); }
});

test('API database failures return a useful error without SQL or credentials', async () => {
  const app = createApp({ listProfiles: async () => { throw new Error('secret connection string / SQL'); } });
  try {
    const response = await app.inject('/api/profiles');
    assert.equal(response.statusCode, 503);
    assert.deepEqual(response.json(), { message: 'Profiles are temporarily unavailable. Please try again.' });
    assert.ok(!response.body.includes('secret'));
  } finally { await app.close(); }
});
