import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const html = await readFile(new URL('../public/dashboard.html', import.meta.url), 'utf8');
const head = html.match(/<script>([\s\S]+?)<\/script>/u)[1];
const tick = () => new Promise((resolve) => setImmediate(resolve));

function orders(label, { page = 1, size = 20, count = 4 } = {}) {
  return {
    page, page_size: size, page_count: count, total: size * count,
    results: [{ payment_no: 'p_test', external_order_no: label, status: 'PAID' }],
  };
}

// 在内存里运行首屏脚本和后台入口。模拟的网络允许已经取消的请求乱序返回。
function dashboard() {
  const calls = [];
  const location = new URL('https://pay.example/admin/orders');
  const nodes = new Map();
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, {
      id, dataset: {}, value: '', hidden: true, events: {}, fields: {},
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener(name, handle) { this.events[name] = handle; },
      setAttribute() {}, removeAttribute() {}, append() {}, close() {},
      reset() { this.fields = {}; },
      replaceChildren() { this.innerHTML = ''; },
      querySelector: (selector) => node(id + selector),
    });
    return nodes.get(id);
  }
  const links = ['orders', 'plugins'].map((key) => Object.assign(node('link-' + key), {
    href: location.origin + '/admin/' + key, dataset: { sectionLink: key },
  }));
  const document = Object.assign(node('document'), {
    body: node('body'), createElement: node, getElementById: node, cookie: '',
    querySelector: (id) => id === 'dialog[open]' ? null : node(id),
    querySelectorAll(selector) {
      if (selector === '[data-section-link]') return links;
      if (selector === '.ui-admin-main > .ui-section') return [node('orders'), node('plugins')];
      if (selector === '#orders form, dialog form') return [node('#order-filters')];
      return [];
    },
  });
  const context = vm.createContext({
    document, location, window: Object.assign(node('window'), { scrollTo() {} }),
    history: { pushState(_state, _title, url) { location.href = url; } },
    AbortController, URLSearchParams, atob, confirm: () => true,
    clearInterval() {}, setTimeout() {}, clearTimeout() {},
    FormData: class { constructor(form) { return new Map(Object.entries(form.fields)); } },
    fetch(path, { signal, method = 'GET' }) {
      if (path === '/admin/api/version') return Promise.resolve(Response.json({ ok: true }));
      return new Promise((resolve, reject) => calls.push({
        path, signal, method, query: new URL(path, location).searchParams, reject,
        respond: (data, status = 200) => resolve(Response.json(data, { status })),
      }));
    },
  });
  vm.runInContext(head, context);
  vm.runInContext(app, context);
  return {
    calls, node,
    rows: () => node('#orders-body').innerHTML,
    click: (id) => node(id).events.click(),
    submit(fields) {
      node('#order-filters').fields = fields;
      return node('#order-filters').events.submit({ preventDefault() {} });
    },
    navigate(name) {
      let intercepted = false;
      node('link-' + name).events.click({ button: 0, preventDefault() { intercepted = true; } });
      assert.equal(intercepted, true, '读取订单时仍应允许无整页刷新的导航');
    },
    action: () => context.runOrderAction({ payment_no: 'p_test' }, { code: 'freeze' }),
    remove: () => node('#order-detail-body').events.click({
      target: { closest: (selector) => selector === '[data-delete-order]' ? { dataset: { deleteOrder: 'p_test' } } : null },
    }),
  };
}

async function ready() {
  const page = dashboard();
  assert.equal(page.calls.length, 1);
  page.calls[0].respond(orders('原订单'));
  await tick();
  assert.equal(page.node('orders').hidden, false);
  return page;
}

test('同参数只复用在途读取，首屏、连续刷新、重复提交都不重复取数，完成后可重新读取', async () => {
  const page = dashboard();
  const first = page.click('#refresh');
  assert.equal(page.calls.length, 1);
  page.calls[0].respond(orders('初次读取'));
  await first;
  await tick();
  const reads = [page.click('#refresh'), page.click('#refresh'), page.submit({ keyword: '  ' })];
  assert.equal(page.calls.length, 2);
  page.calls[1].respond(orders('合并的读取'));
  await Promise.all(reads);
  assert.match(page.rows(), /合并的读取/u);
  assert.equal(page.node('#admin-notice').textContent, '订单数据已刷新');
  const next = page.click('#refresh');
  assert.equal(page.calls.length, 3);
  page.calls[2].respond(orders('再次读取'));
  await next;
  assert.match(page.rows(), /再次读取/u);
});

test('筛选替换刷新和上一组查询，迟到的成功或失败均不覆盖最新结果', async () => {
  const page = await ready();
  const pending = [
    page.click('#refresh'),
    page.submit({ keyword: '旧' }),
    page.submit({ keyword: ' 新 & 新 ', status: 'PAID' }),
  ];
  assert.ok(page.calls[1].signal.aborted);
  assert.ok(page.calls[2].signal.aborted);
  assert.equal(page.calls[3].query.get('keyword'), '新 & 新');
  assert.equal(page.calls[3].query.get('status'), 'PAID');
  page.calls[2].reject(new Error('过期的错误'));
  await tick();
  pending.push(page.submit({ keyword: '新 & 新', status: 'PAID' }));
  assert.equal(page.calls.length, 4);
  page.calls[3].respond(orders('最新筛选'));
  await tick();
  page.calls[1].respond(orders('已过期', { page: 3 }));
  await Promise.all(pending);
  assert.match(page.rows(), /最新筛选/u);
  assert.equal(page.node('#orders-page-state').textContent, '第 1 / 4 页');
  assert.equal(page.node('#admin-notice').textContent, undefined);
});

test('翻页双击不跳页；改变页大小、重置筛选回到第一页，以服务端页码为准', async () => {
  const page = await ready();
  const next = [page.click('#orders-next-page'), page.click('#orders-next-page')];
  assert.equal(page.calls.length, 2);
  assert.equal(page.calls[1].query.get('page'), '2');
  page.calls[1].respond(orders('第二页', { page: 2 }));
  await Promise.all(next);
  const older = page.click('#orders-next-page');
  assert.equal(page.calls[2].query.get('page'), '3');
  const size = page.node('#orders-page-size');
  size.value = '50';
  const resized = size.events.change();
  assert.ok(page.calls[2].signal.aborted);
  assert.equal(page.calls[3].query.get('page_size'), '50');
  assert.equal(page.calls[3].query.get('page'), '1');
  await page.click('#orders-prev-page');
  await page.click('#orders-next-page');
  assert.equal(page.calls.length, 4);
  page.calls[3].respond(orders('每页 50', { size: 50 }));
  page.calls[2].respond(orders('旧页', { page: 3 }));
  await Promise.all([older, resized]);
  assert.equal(size.value, '50');
  assert.match(page.rows(), /每页 50/u);
  const filtered = page.submit({ keyword: '待重置' });
  const reset = page.click('#order-filter-reset');
  assert.equal(page.calls[5].query.has('keyword'), false);
  assert.equal(page.calls[5].query.get('page_size'), '50');
  page.calls[4].respond(orders('过期'));
  page.calls[5].respond(orders('重置', { size: 50 }));
  await Promise.all([filtered, reset]);
  const clamped = page.click('#orders-next-page');
  page.calls[6].respond(orders('最后只剩一页', { count: 1, size: 50 }));
  await clamped;
  assert.equal(page.node('#orders-next-page').disabled, true);
  assert.equal(page.node('#orders-page-state').textContent, '第 1 / 1 页');
});

test('切换栏目可中止首屏和手动查询，返回订单栏目不复用旧请求', async () => {
  const page = dashboard();
  page.navigate('plugins');
  assert.ok(page.calls[0].signal.aborted);
  page.navigate('orders');
  page.calls[2].respond(orders('重进栏目'));
  await tick();
  const refresh = page.click('#refresh');
  page.navigate('plugins');
  assert.ok(page.calls[3].signal.aborted);
  page.navigate('orders');
  page.calls[5].respond(orders('最新页面'));
  await tick();
  page.calls[0].respond(orders('旧首屏'));
  page.calls[3].respond(orders('旧刷新'));
  await refresh;
  await tick();
  assert.match(page.rows(), /最新页面/u);
  assert.equal(page.node('orders').hidden, false);
  assert.equal(page.node('plugins').hidden, true);
});

for (const [action, method] of [['action', 'POST'], ['remove', 'DELETE']]) {
  test(method + ' 完成后必须重新读取，不能沿用写入前已发出的相同 GET', async () => {
    const page = await ready();
    const stale = page.click('#refresh');
    const writing = page[action]();
    assert.equal(page.calls[2].method, method);
    page.calls[2].respond({ message: '操作成功' });
    await tick();
    assert.equal(page.calls.length, 4);
    assert.ok(page.calls[1].signal.aborted);
    assert.equal(page.calls[3].path, page.calls[1].path);
    page.calls[3].respond(orders('操作后'));
    await writing;
    page.calls[1].respond(orders('操作前'));
    await stale;
    assert.match(page.rows(), /操作后/u);
    assert.equal(page.node('#admin-notice').textContent, '操作成功');
  });
}

test('写入成功但刷新失败时清空旧操作，重试仅重新读取', async () => {
  const page = await ready();
  const writing = page.action();
  page.calls[1].respond({ message: '操作成功' });
  await tick();
  assert.doesNotMatch(page.rows(), /原订单/u);
  page.calls[2].respond({ error: '读取出错' }, 500);
  await writing;
  assert.match(page.rows(), /无法加载订单/u);
  const retry = page.click('#refresh');
  assert.deepEqual(page.calls.map(({ method }) => method), ['GET', 'POST', 'GET', 'GET']);
  page.calls[3].respond(orders('写后重读'));
  await retry;
  assert.match(page.rows(), /写后重读/u);
});

test('手动查询失败可以重试，不会卡在正在读取或误报刷新成功', async () => {
  const page = await ready();
  const failed = page.click('#refresh');
  page.calls[1].respond({ error: '读取出错' }, 400);
  await failed;
  assert.equal(page.node('#orders-summary').textContent, '订单读取失败');
  assert.equal(page.node('#admin-notice').textContent, '读取出错');
  const retry = page.click('#refresh');
  page.calls[2].respond(orders('重试'));
  await retry;
  assert.match(page.rows(), /重试/u);
});
