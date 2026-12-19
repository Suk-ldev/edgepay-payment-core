/**
 * 流水轮询失败要能推告警。
 *
 * 付呗新版登录强制滑块，会话失效必须人去后台重新粘贴——这种「平台侧坏了」的
 * 失败只落日志的话，等发现时已经掉一批单。轮询失败走统一告警（同一事件
 * 静默期内不重复推），恢复（下一轮成功）后销案。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { webcrypto } from 'node:crypto';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const { createTestWorker, allowAllPlugins, licenseAllowing } = await import('./helpers/worker.mjs');
const { fakeReceiptPlugin } = await import('./helpers/fake-plugins.mjs');
const { encryptSetting } = await import('../src/runtime-settings.js');

const PLUGIN_CODE = 'fake_receipt';
const CONFIG_KEY = 'test-config-encryption-key';

class Statement {
  constructor(database, sql) {
    this.database = database;
    this.sql = sql.replace(/\s+/gu, ' ').trim();
    this.values = [];
  }

  bind(...values) {
    this.values = values;
    return this;
  }

  async first() {
    if (this.sql.includes("setting_key = 'watcher_presence'")) return null;
    if (this.sql.includes('FROM runtime_settings')) {
      const value = this.database.settings.get(String(this.values[0]));
      return value === undefined ? null : { value_text: value, updated_at: this.database.now };
    }
    if (this.sql.includes('WHERE payment_no = ?')) return null;
    return null;
  }

  async all() {
    // receiptWatcherAccounts 从 payment_attempts 里捞 PAYING 订单——
    // 返回一张待支付单，轮询才会真正调到插件的 pollReceipts。
    if (this.sql.includes('FROM payment_attempts')) {
      return { results: [{
        payment_no: 'p_alert', external_order_no: 'ORDER-1', plugin_code: PLUGIN_CODE,
        expected_amount_fen: 100, currency: 'CNY', status: 'PAYING', provider_trade_no: '',
        paid_at: null, expires_at: '2099-01-01T00:00:00.000Z',
        created_at: '2026-12-19T11:00:00.000Z', updated_at: '2026-12-19T11:00:00.000Z',
        metadata_json: JSON.stringify({ channel_id: 1, epay_type: 'wxpay' }),
      }] };
    }
    return { results: [] };
  }

  async run() {
    if (this.sql.includes('INTO runtime_settings')) {
      this.database.settings.set(String(this.values[0]), String(this.values[1]));
      return { meta: { changes: 1 } };
    }
    return { meta: { changes: 0 } };
  }
}

class Database {
  constructor(settings) {
    this.settings = settings;
    this.now = '2026-12-19T12:00:00.000Z';
  }

  prepare(sql) {
    return new Statement(this, sql);
  }
}

async function fixture({ onPoll, alertConfig }) {
  const settings = new Map([
    ['channels', JSON.stringify([{
      id: 1, name: '假码牌', plugin_code: PLUGIN_CODE, pay_types: ['wxpay'], weight: 100, enabled: true, sort: 0,
    }])],
    ['plugin_config', await encryptSetting(
      { [PLUGIN_CODE]: { receipt_qrcode_image: 'data:image/png;base64,iVBORw0KGgo=', enabled: true } },
      CONFIG_KEY,
      'plugin_config',
    )],
    ['alert_config', await encryptSetting(alertConfig, CONFIG_KEY, 'alert_config')],
  ]);
  const database = new Database(settings);
  const worker = createTestWorker({
    plugins: [fakeReceiptPlugin(PLUGIN_CODE, {
      name: '假收款监听',
      payTypes: ['wxpay'],
      onPoll: onPoll ?? null,
    })],
    authorizePlugin: allowAllPlugins,
    license: licenseAllowing([PLUGIN_CODE]),
  });
  const env = {
    DB: database,
    CONFIG_ENCRYPTION_KEY: CONFIG_KEY,
    ADMIN_TOKEN: 'admin-token',
    ADMIN_USERNAME: 'admin',
    EPAY_PID: '1000',
    EPAY_KEY: 'epay-key',
    POLL_TRIGGER_TOKEN: 'poll-trigger-token',
    PUBLIC_BASE_URL: 'https://pay.example',
  };
  return { worker, env, database };
}

async function triggerPoll(worker, env) {
  return worker.fetch(
    new Request(`https://pay.example/internal/receipt-poll?token=${env.POLL_TRIGGER_TOKEN}`),
    env,
    { waitUntil() {} },
  );
}

test('轮询抛错时推送 critical 告警，恢复后销案', async () => {
  let fail = true;
  const { worker, env, database } = await fixture({
    alertConfig: { enabled: true, provider: 'webhook', url: 'https://hooks.example/alert' },
    onPoll: () => { if (fail) throw new Error('付呗登录会话已失效，需要在支付站后台重新获取登录会话'); },
  });
  const posts = [];
  // emitAlert 走 globalThis.fetch（Workers 的 fetch 是全局注入），测试临时替换。
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    posts.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
    return new Response('ok', { status: 200 });
  };
  const restore = () => { globalThis.fetch = originalFetch; };
  const pollEnv = env;

  try {
    const failing = await (await triggerPoll(worker, pollEnv)).json();
  assert.equal(failing.results[0].status, 'error');
    assert.equal(failing.results[0].status, 'error');
    assert.equal(posts.length, 1, '失败要推一条告警');
    assert.equal(posts[0].body.event, `receipt_poll_failed:${PLUGIN_CODE}`);
    assert.equal(posts[0].body.level, 'critical');
    assert.match(posts[0].body.message, /登录会话/u);

    // 静默期内再失败：不重复推。
    await triggerPoll(worker, pollEnv);
    assert.equal(posts.length, 1);

    // 恢复：销案（清状态），再失败时能立刻重新告警。
    fail = false;
    const recovered = await (await triggerPoll(worker, pollEnv)).json();
    assert.equal(recovered.results[0].status, 'ok');
    assert.equal(posts.length, 1);
    fail = true;
    await triggerPoll(worker, pollEnv);
    assert.equal(posts.length, 2, '销案后的新失败要重新推送');
  } finally {
    restore();
  }
  void database;
});
