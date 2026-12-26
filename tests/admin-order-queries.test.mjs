import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { RUNTIME_KEY, createPluginRegistry, freePlugins } from '../src/index.js';
import { adminOrderDetails, listAdminOrders } from '../src/order-actions.js';

const schema = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(schema);
  db.exec(`
    WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<12)
    INSERT INTO payment_attempts (
      payment_no, external_order_no, plugin_code, expected_amount_fen, status,
      expires_at, created_at, updated_at, metadata_json
    )
    SELECT 'p_' || n, 'EXT-' || n, 'alipay_api', 1000,
      CASE WHEN n = 11 THEN 'PAYING' ELSE 'PAID' END,
      '2001-01-01', printf('2000-01-%02d', n), '2000-01-01', '{"channel_name":"测试"}'
    FROM seq;
    INSERT INTO receipt_events (source, event_id, payment_no, amount_fen, received_at, state, raw_json)
    VALUES ('alipay_api', 'old', 'p_1', 1000, '2000-01-01', 'PROCESSED', '{}'),
           ('alipay_api', 'bad', 'p_11', 1000, '2000-01-11', 'REJECTED', '{}'),
           ('alipay_api', 'paid', 'p_12', 1000, '2000-01-12', 'PROCESSED', '{}'),
           ('alipay_api', 'extra', 'p_12', 1000, '2000-01-13', 'RECEIVED', '{}');
    INSERT INTO refund_orders (refund_no, payment_no, refund_amount_fen, method, status, created_at, updated_at)
    VALUES ('r1', 'p_1', 800, 'MANUAL', 'SUCCEEDED', '2000-01-01', '2000-01-01'),
           ('r2', 'p_12', 300, 'API', 'FAILED', '2000-01-12', '2000-01-12'),
           ('r3', 'p_12', 100, 'API', 'PROCESSING', '2000-01-13', '2000-01-13'),
           ('r4', 'p_12', 200, 'MANUAL', 'SUCCEEDED', '2000-01-14', '2000-01-14');
  `);

  // 每次 batch / all 记一次往返，同时用 SQLite 查看实际查询计划。
  const calls = [];
  function prepare(sql, params = []) {
    return {
      bind(...values) { return prepare(sql, values); },
      execute() { return { results: db.prepare(sql).all(...params) }; },
      plan() {
        return db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params).map((step) => step.detail).join('\n');
      },
      async all() {
        calls.push([this.plan()]);
        return this.execute();
      },
    };
  }
  const DB = {
    prepare,
    async batch(statements) {
      calls.push(statements.map((s) => s.plan()));
      return statements.map((s) => s.execute());
    },
  };
  return { env: { DB, [RUNTIME_KEY]: { registry: createPluginRegistry(freePlugins) } }, calls };
}

test('订单列表一次往返，按创建时间取页后仅按单号汇总事件和退款', async (t) => {
  const { env, calls } = fixture(t);
  const page = await listAdminOrders(env, { page_size: 10 });
  assert.equal(calls.length, 1);
  const [, count, list] = calls[0];
  assert.doesNotMatch(count, /receipt_events|refund_orders/u);
  assert.match(list, /idx_payment_attempts_created/u);
  assert.doesNotMatch(list, /SCAN (receipt_events|refund_orders)\b/u);
  assert.equal(page.total, 12);
  assert.equal(page.results.length, 10);
  const [paid, expired] = page.results;
  assert.equal(paid.payment_no, 'p_12');
  assert.equal(paid.callback_status, 'SUCCESS');
  assert.equal(paid.callback_times, 2);
  assert.equal(paid.listener_source.event_id, 'extra');
  assert.equal(paid.refundable_amount_fen, 700);
  assert.equal(expired.status, 'EXPIRED');
  const beyond = await listAdminOrders(env, { page: 99, page_size: 10 });
  assert.equal(beyond.page, 2);
  assert.deepEqual(beyond.results.map((row) => row.payment_no), ['p_2', 'p_1']);
  assert.equal(beyond.results[1].refundable_amount_fen, 200);
});

test('订单计数与分页共享筛选条件，过期更新先于筛选，回调筛选沿用最近一条事件', async (t) => {
  const { env, calls } = fixture(t);
  const failed = await listAdminOrders(env, { callback_status: 'FAILED', status: 'EXPIRED' });
  assert.equal(failed.total, 1);
  assert.equal(failed.results[0].payment_no, 'p_11');
  const processing = await listAdminOrders(env, { callback_status: 'PROCESSING', keyword: 'EXT-12' });
  assert.equal(processing.total, 1);
  assert.equal(processing.results[0].payment_no, 'p_12');
  assert.equal((await listAdminOrders(env, { callback_status: 'NONE' })).total, 9);
  const empty = await listAdminOrders(env, { status: 'PAYING', page: 5 });
  assert.equal(empty.page_count, 0);
  assert.deepEqual(empty.results, []);
  assert.equal(calls.length, 4);
});

test('订单详情一次往返，保留事件、退款、过期与查无订单的处理', async (t) => {
  const { env, calls } = fixture(t);
  const details = await adminOrderDetails(env, 'p_12');
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0][1], /SCAN (receipt_events|refund_orders)\b/u);
  assert.equal(details.metadata.channel_name, '测试');
  assert.equal(details.order.refundable_amount_fen, 700);
  assert.equal(details.refunds.length, 3);
  assert.deepEqual(details.callback_events.map((event) => event.source.event_id), ['extra', 'paid']);
  assert.equal((await adminOrderDetails(env, 'p_11')).order.status, 'EXPIRED');
  await assert.rejects(adminOrderDetails(env, 'missing'), /订单不存在/u);
});
