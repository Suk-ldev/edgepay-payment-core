import assert from 'node:assert/strict';
import test from 'node:test';
import { createAdminSession } from '../src/admin-auth.js';
import { databaseCacheKey, timeDatabase, withServerTiming } from '../src/core/server-timing.js';
import { writePlainJsonSetting } from '../src/runtime-settings.js';
import { createTestWorker } from './helpers/worker.mjs';

const get = (path, headers) => new Request('https://example.test' + path, { headers });
const timing = (response) => response.headers.get('Server-Timing');
const workerOnly = /^worker;dur=\d+$/u;

test('重叠查询只计一次时间，批处理保留原生语句并只计一次往返', async (t) => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const a = Promise.withResolvers();
  const b = Promise.withResolvers();
  const bound = Object.freeze({
    first(column) { assert.equal(this, bound); assert.equal(column, 'value'); return a.promise; },
    all() { return b.promise; },
  });
  const original = Object.freeze({
    prepare() { assert.equal(this, original); return { bind: () => bound }; },
    async batch(items) {
      assert.equal(this, original);
      assert.equal(items[0], bound);
      assert.equal(items[1], bound);
      now += 5;
      return ['ok'];
    },
  });
  const db = timeDatabase(get('/admin/api/orders?keyword=private'), { DB: original });
  const statement = db.prepare('private sql').bind('private value');
  now = 1;
  const first = statement.first('value');
  now = 4;
  const all = statement.all();
  now = 9;
  a.resolve(7);
  assert.equal(await first, 7);
  now = 12;
  b.resolve({ results: [] });
  assert.deepEqual(await all, { results: [] });
  now = 15;
  assert.deepEqual(await db.batch([statement, statement]), ['ok']);
  const response = new Response(null, { headers: { 'Server-Timing': 'other;dur=1' } });
  assert.equal(withServerTiming(response, 0, db), response);
  assert.equal(timing(response), 'other;dur=1, worker;dur=20, db;dur=16;desc="3"');
});

test('同一绑定的并发请求独立计数，失败不吞异常，非查询路由不包装数据库', async () => {
  const error = new Error('private failure');
  const original = { prepare: () => ({ async run() { throw error; } }) };
  const one = timeDatabase(get('/api/home'), { DB: original });
  const two = timeDatabase(get('/api/cashier/context?biz_no=private'), { DB: original });
  assert.equal(databaseCacheKey(one), original);
  assert.equal(databaseCacheKey(two), original);
  assert.equal(databaseCacheKey(original), original);
  await assert.rejects(one.prepare('private sql').run(), (thrown) => thrown === error);
  assert.match(timing(withServerTiming(new Response(), Date.now(), one)), /db;dur=\d+;desc="1"$/u);
  assert.match(timing(withServerTiming(new Response(), Date.now(), two)), /db;dur=\d+;desc="0"$/u);
  for (const path of ['/admin/login', '/api/watcher/snapshot', '/api/pay/1/notify', '/api/cashier/pay-order',
    '/api.php?callback=/admin/api/orders', '/styles.css']) {
    const env = { DB: original };
    assert.equal(timeDatabase(get(path), env), null);
    assert.equal(env.DB, original);
  }
  assert.equal(timeDatabase(new Request(get('/admin/api/site'), { method: 'PUT' }), { DB: original }), null);
});

test('真实路由的设置缓存跨请求复用，写入后立即失效，只有查询成功时输出数据库统计', async () => {
  let stored;
  const DB = Object.freeze({
    prepare: () => ({
      bind: (key, value) => ({
        async first() { return key === 'site_config' && stored ? { value_text: stored } : null; },
        async run() { stored = value; },
      }),
    }),
  });
  const worker = createTestWorker();
  const env = Object.freeze({ DB, ADMIN_TOKEN: crypto.randomUUID() });
  const cookie = (await createAdminSession(env)).split(';')[0];
  const fetch = (path, headers) => worker.fetch(get(path, headers), env, {});
  const count = async (path, calls, headers) => {
    const response = await fetch(path, headers);
    assert.equal(response.status, 200);
    assert.match(timing(response), new RegExp('^worker;dur=[0-9]+, db;dur=[0-9]+;desc="' + calls + '"$'));
  };
  await count('/admin/api/site', 2, { cookie });
  await count('/admin/api/site', 0, { cookie });
  await count('/api/contact', 0);
  await writePlainJsonSetting(env, 'site_config', { merchant_name: 'changed' });
  await count('/api/contact', 1);
  const unauthorized = await fetch('/admin/api/site');
  assert.equal(unauthorized.status, 401);
  assert.match(timing(unauthorized), workerOnly);
  const missing = await fetch('/api/cashier/pay-order-status?pay_no=private');
  assert.equal(missing.status, 404);
  assert.match(timing(missing), workerOnly);
});

test('静态缓存、条件响应、重定向、Cookie 和异常处理保留原语义', async (t) => {
  const worker = createTestWorker();
  const env = { ADMIN_TOKEN: crypto.randomUUID(), DB: { prepare() { throw new Error('private failure'); } } };
  const fetch = (path, headers) => worker.fetch(get(path, headers), env, {});
  const asset = await fetch('/styles.css');
  assert.match(timing(asset), workerOnly);
  const etag = asset.headers.get('etag');
  const cached = await fetch('/styles.css', { 'if-none-match': etag });
  assert.equal(cached.status, 304);
  assert.equal(cached.body, null);
  assert.equal(cached.headers.get('etag'), etag);
  assert.equal(cached.headers.get('cache-control'), asset.headers.get('cache-control'));
  const redirect = await fetch('/admin/site');
  assert.equal(redirect.status, 303);
  assert.equal(redirect.headers.get('location'), 'https://example.test/admin/login');
  assert.match(timing(redirect), workerOnly);
  const login = await fetch('/admin');
  assert.match(login.headers.get('set-cookie'), /^admin_captcha=/u);
  assert.match(timing(login), workerOnly);
  t.mock.method(console, 'error', () => {});
  const failed = await fetch('/api/contact');
  assert.equal(failed.status, 500);
  assert.deepEqual(await failed.json(), { error: 'internal_error' });
  assert.match(timing(failed), workerOnly);
});
