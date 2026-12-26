import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { signEpayV1 } from '../src/epay-v1.js';
import { encryptSetting } from '../src/runtime-settings.js';
import { fakeDirectPlugin } from './helpers/fake-plugins.mjs';
import { createTestWorker } from './helpers/worker.mjs';

const schema = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
const marker = '__edgepay_asset_v1__';
const image = 'data:image/png;base64,' + 'Q'.repeat(8_000);
const origin = 'https://pay.example';

async function fixture(t, { inline = false, beforeActivate, authorizePlugin } = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(schema);
  // 模拟只更新 Worker、尚未升级索引的旧库。
  db.exec('DROP INDEX IF EXISTS idx_payment_attempts_created; DROP INDEX IF EXISTS idx_payment_attempts_status_expire;');
  const secret = crypto.randomUUID();
  const put = db.prepare("INSERT INTO runtime_settings VALUES (?, ?, '2026-01-01')");
  const paymentPlugin = fakeDirectPlugin('test_card', { tier: 'FREE' });
  const providerCalls = [];
  const worker = createTestWorker({
    plugins: [{
      ...paymentPlugin,
      createPayment(context) {
        providerCalls.push(context.order.payNo);
        return paymentPlugin.createPayment(context);
      },
    }],
    authorizePlugin,
  });
  put.run('channels', JSON.stringify([
    { id: 1, plugin_code: 'wxpay_receipt', pay_types: ['wxpay'], order_expire_minutes: 8 },
    { id: 2, plugin_code: 'test_card', pay_types: ['bank'] },
  ]));
  put.run('site_config', JSON.stringify({ order_expire_minutes: 7 }));
  put.run('plugin_config', await encryptSetting({
    wxpay_receipt: {
      sms_forwarder_secret: 'test-only', receipt_qrcode_image: inline ? image : marker,
      ...(inline ? {} : { unused_field: marker }),
    },
  }, secret, 'plugin_config'));
  for (const field of ['receipt_qrcode_image', 'unused_field']) {
    const key = 'plugin_asset:wxpay_receipt:' + field;
    put.run(key, await encryptSetting({ value: field === 'unused_field' ? 'unused' : image }, secret, key));
  }
  const calls = [];
  const DB = {
    prepare(sql) {
      const query = db.prepare(sql);
      return {
        bind(...args) {
          const text = sql.replace(/\s+/gu, ' ').trim();
          const record = () => calls.push({ sql: text, key: text.includes('runtime_settings') ? args[0] : '' });
          return {
            async first() { record(); return query.get(...args) ?? null; },
            async all() { record(); return { results: query.all(...args) }; },
            async run() {
              record();
              if (text.startsWith('UPDATE payment_attempts SET plugin_code')) beforeActivate?.(db);
              return { meta: query.run(...args) };
            },
          };
        },
      };
    },
  };
  const env = { DB, EPAY_PID: '1000', EPAY_KEY: 'test-key', CONFIG_ENCRYPTION_KEY: secret };
  const request = async (path, data) => {
    const response = await worker.fetch(new Request(origin + path, data ? {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
    } : {}), env, { waitUntil() {} });
    return response.json();
  };
  const mapi = async (outTradeNo, type = 'bank', money = '1.00') => {
    const input = {
      pid: env.EPAY_PID, type, money, out_trade_no: outTradeNo, name: '本地订单',
      notify_url: 'https://merchant.example/notify', clientip: '192.0.2.1', sign_type: 'MD5',
    };
    return request('/mapi.php', { ...input, sign: await signEpayV1(input, env.EPAY_KEY) });
  };
  const confirm = (bizNo, type = 'wxpay') => request('/api/cashier/confirm', { biz_no: bizNo, type });
  const row = (no) => db.prepare('SELECT * FROM payment_attempts WHERE external_order_no = ?').get(no);
  const paymentCalls = () => calls.filter(({ sql }) => sql.includes('payment_attempts')).map(({ sql }) => sql);
  return { db, calls, paymentCalls, providerCalls, request, mapi, confirm, row };
}

test('草稿命中唯一约束才回读，同一商户单号并发提交不更改原订单', async (t) => {
  const { mapi, paymentCalls, row } = await fixture(t);
  const first = await mapi('DRAFT');
  assert.equal(first.code, 1);
  assert.equal(paymentCalls().length, 1);
  assert.match(paymentCalls()[0], /^INSERT INTO payment_attempts/u);
  const original = row('DRAFT');
  assert.equal(original.status, 'PENDING');
  assert.equal((await mapi('DRAFT', 'bank', '3.00')).trade_no, first.trade_no);
  assert.deepEqual(row('DRAFT'), original);
  const pair = await Promise.all([mapi('SAME'), mapi('SAME')]);
  for (const result of pair) assert.equal(result.trade_no, row('SAME').payment_no);
  assert.ok(paymentCalls().every((sql) => !sql.startsWith('UPDATE')));
});

test('扫码确认只写一次，超时订单不占金额，不扫描更新其他订单', async (t) => {
  const { db, calls, mapi, paymentCalls, row, confirm, request } = await fixture(t);
  const expired = await mapi('OLD', 'wxpay');
  assert.equal(expired.qrcode, image);
  assert.ok(!calls.some(({ key }) => key === 'site_config'), '该通道已设置自己的超时分钟数');
  db.exec("UPDATE payment_attempts SET expires_at = '2000-01-01' WHERE external_order_no = 'OLD'");
  const draft = await mapi('DRAFT');
  calls.length = 0;
  const result = await confirm('DRAFT');
  assert.equal(result.code, 200);
  assert.equal(result.data.trade_no, draft.trade_no);
  assert.equal(result.data.pay_info.qrcode_image, image);
  assert.equal(result.data.pay_info.amount, '1.00');
  assert.equal(paymentCalls().length, 3, '只读取目标单与有效单，然后激活一次');
  assert.equal(paymentCalls().filter((sql) => sql.startsWith('UPDATE')).length, 1);
  const saved = row('DRAFT');
  const metadata = JSON.parse(saved.metadata_json);
  assert.equal(metadata.presentation.pay_params.qrcode_image, marker);
  assert.equal(metadata.order_expire_minutes, 8);
  assert.equal((await confirm('DRAFT')).data.trade_no, draft.trade_no);
  assert.deepEqual(row('DRAFT'), saved);
  assert.equal((await confirm('OLD')).code, 400);
  const old = await request('/api.php?act=order&pid=1000&key=test-key&out_trade_no=OLD');
  assert.equal(old.status, 0);
  assert.equal(row('OLD').status, 'PAYING', '到期落库仍由定时任务负责');
  assert.equal(paymentCalls().filter((sql) => sql.startsWith('UPDATE')).length, 1);
});

test('查看收款码只读取目标图片，旧版内联和新版拆分均可用', async (t) => {
  for (const inline of [false, true]) {
    const { db, request, calls } = await fixture(t, { inline });
    db.prepare(`
      INSERT INTO payment_attempts (payment_no, external_order_no, plugin_code, expected_amount_fen,
        status, expires_at, created_at, updated_at, metadata_json)
      VALUES ('p_qr', 'QR', 'wxpay_receipt', 100, 'PAYING', '2099', '2000', '2000', ?)
    `).run(JSON.stringify({ presentation: { pay_params: { qrcode_image: marker } } }));
    const result = await request('/api/cashier/pay-order?pay_no=p_qr');
    assert.equal(result.data.presentation.pay_params.qrcode_image, image);
    const assets = calls.map(({ key }) => key).filter((key) => key.startsWith('plugin_asset:'));
    assert.deepEqual(assets, inline ? [] : ['plugin_asset:wxpay_receipt:receipt_qrcode_image']);
  }
});

test('直连确认保留授权和渠道回写，仅首次成功改写草稿的请求才向上游下单', async (t) => {
  const { mapi, confirm, row, providerCalls } = await fixture(t);
  const { trade_no: no } = await mapi('CARD');
  const results = await Promise.all([confirm('CARD', 'bank_ch_2'), confirm('CARD', 'bank_ch_2')]);
  assert.ok(results.some((r) => r.code === 200));
  assert.equal((await confirm('CARD', 'bank_ch_2')).data.trade_no, no);
  assert.deepEqual(providerCalls, [no]);
  const payment = row('CARD');
  assert.equal(payment.provider_trade_no, 'test_card_trade');
  assert.equal(JSON.parse(payment.metadata_json).provider_callback_url, origin + '/api/pay/' + no + '/callback');
  const denied = await fixture(t, { authorizePlugin: () => { throw new Error('未授权'); } });
  await denied.mapi('DENIED');
  assert.match((await denied.confirm('DENIED', 'bank_ch_2')).msg, /未授权/u);
  assert.equal(denied.row('DENIED').status, 'FAILED');
  assert.deepEqual(denied.providerCalls, []);
});

test('确认过程中先收到已支付回调，不得再向上游下单或覆盖支付状态', async (t) => {
  const { mapi, confirm, row, providerCalls } = await fixture(t, {
    beforeActivate: (db) => db.exec("UPDATE payment_attempts SET status = 'PAID', provider_trade_no = 'earlier'"),
  });
  await mapi('RACE');
  assert.equal((await confirm('RACE', 'bank_ch_2')).code, 400);
  assert.equal(row('RACE').status, 'PAID');
  assert.equal(row('RACE').provider_trade_no, 'earlier');
  assert.deepEqual(providerCalls, []);
});
