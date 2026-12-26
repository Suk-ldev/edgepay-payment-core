import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';

const bundle = await readFile(new URL('../public/cashier/assets/cashier.js', import.meta.url), 'utf8');
const custom = await readFile(new URL('../public/cashier/custom.js', import.meta.url), 'utf8');

// 发行包没有 Vue 源文件。取出它的真实 API 函数和开头的展示逻辑，
// 用模拟的 HTTP 客户端执行。重新打包换了函数名时，必须同步核对调用点。
async function fixture() {
  const prefix = bundle.slice(0, bundle.indexOf('\nvar e=Object.create'));
  const getters = bundle.match(/function (?:Xd|\$d|ef)\(e\)\{return tf\(.*?\)\}/gu);
  assert.equal(getters.length, 3);
  assert.match(bundle, /Y_=qc\(\{history:.*Y_\.afterEach/u);
  const document = new EventTarget();
  const updates = [];
  document.addEventListener('edgepay:cashier-config', ({ detail }) => updates.push(detail));
  const calls = [];
  let afterEach;
  const env = {
    document, CustomEvent, queueMicrotask, Zc: '/api',
    Y_: { afterEach(callback) { afterEach = callback; } },
    tf({ url }) {
      const pending = Promise.withResolvers();
      calls.push({ url, ...pending });
      return pending.promise;
    },
  };
  runInNewContext(prefix + getters.join('\n'), env);
  await setImmediate();
  return {
    calls, updates, context: env.Xd, order: env.$d, poll: env.ef,
    ready: () => document.dispatchEvent(new Event('DOMContentLoaded')),
    navigate: () => afterEach({ path: '/payment/p_test' }, { path: '/cashier/demo' }),
  };
}

test('收银台与付款页共用各自的首个响应，仅通知标题和页脚，状态轮询不触发展示更新', async () => {
  assert.doesNotMatch(custom, /\bfetch\(|\/api\/cashier\//u);
  assert.match(custom, /footer\.append\(safeFooterFragment\(html\)\)/u);
  const fx = await fixture();
  const pending = fx.context('demo');
  assert.equal(pending, fx.calls[0].promise);
  const config = { title: '商户', cashier_footer_html: '<b>联系客服</b>' };
  const response = { data: { public_config: { ...config, extra: 'hidden' }, order: { amount: 1234 } } };
  fx.calls[0].resolve(response);
  assert.equal(await pending, response);
  assert.equal(fx.updates.length, 0);
  fx.ready();
  await setImmediate();
  assert.deepEqual(structuredClone(fx.updates), [config]);

  fx.navigate();
  fx.order('p_test');
  fx.calls[1].resolve({ data: { public_config: config } });
  fx.poll('p_test');
  fx.calls[2].resolve({ data: { status: 1 } });
  await setImmediate();
  assert.deepEqual(structuredClone(fx.updates), [config, null, config]);
  assert.deepEqual(fx.calls.map((call) => call.url), [
    '/api/cashier/context', '/api/cashier/pay-order', '/api/cashier/pay-order-status',
  ]);
});

test('旧页和过时刷新的响应不会覆盖当前页脚，失败保留原请求错误并支持重试', async () => {
  const fx = await fixture();
  fx.ready();
  fx.context('demo');
  fx.navigate();
  const failed = fx.order('p_test');
  fx.calls[1].reject(new Error('offline'));
  await assert.rejects(failed, /offline/u);
  fx.order('p_test');
  fx.order('p_test');
  for (const i of [3, 2, 0]) fx.calls[i].resolve({ data: { public_config: { title: String(i) } } });
  await setImmediate();
  assert.deepEqual(fx.updates.map((value) => value?.title), [undefined, '3']);
});
