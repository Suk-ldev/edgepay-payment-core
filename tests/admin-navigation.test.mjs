import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const script = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const tick = () => new Promise((resolve) => setImmediate(resolve));

// 运行整个后台入口，记录真实的 fetch、侧栏事件、浏览器历史和定时器。所有数据都在内存中。
function dashboard(path = '/admin/') {
  const location = new URL(path, 'https://pay.example');
  const sections = ['site', 'status', 'plugins', 'channels', 'orders', 'alerts', 'keys', 'docs'];
  const calls = [];
  const timers = new Set();
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      id, dataset: {}, value: '', hidden: true, events: {},
      addEventListener(name, handler) { this.events[name] = handler; },
      setAttribute() {}, removeAttribute() {}, append() {}, reset() {},
      replaceChildren() { this.innerHTML = ''; },
      classList: { toggle() {}, remove() {}, add() {} },
      querySelector: (selector) => element(id + selector),
      querySelectorAll: () => [], closest: element,
    });
    return elements.get(id);
  }
  const links = sections.map((name) => Object.assign(element('link-' + name), {
    href: new URL('/admin/' + name, location).href, dataset: { sectionLink: name },
  }));
  const document = Object.assign(element('document'), {
    body: element('body'), cookie: '', createElement: element, getElementById: element,
    querySelector: (id) => id === 'dialog[open]' ? null : element(id),
    querySelectorAll(selector) {
      if (selector === '[data-section-link]') return links;
      if (selector === '.ui-admin-main > .ui-section') return sections.map(element);
      return [];
    },
  });
  const window = Object.assign(element('window'), { scrollTo() {} });
  const context = vm.createContext({
    document, window, location, history: { pushState(_state, _title, url) { location.href = url; } },
    AbortController, URLSearchParams, atob,
    setTimeout() {}, clearTimeout() {},
    setInterval(callback) { timers.add(callback); return callback; },
    clearInterval(callback) { timers.delete(callback); },
    fetch(url, { signal, method }) {
      return new Promise((resolve) => calls.push({
        url, signal, method: method ?? 'GET',
        respond: (body = {}, status = 200) => resolve(Response.json(body, { status })),
      }));
    },
  });
  vm.runInContext(script, context);
  function click(name, event = {}) {
    let intercepted = false;
    element('link-' + name).events.click({ button: 0, preventDefault() { intercepted = true; }, ...event });
    return intercepted;
  }
  return { calls, timers, element, click, location, window, document };
}

test('短时间切换栏目只读取目标 API，浏览器回退也重新读取，修饰键保留原生行为', async () => {
  const page = dashboard();
  assert.equal(page.calls[0].url, '/admin/api/site');
  page.calls[0].respond({ config: {} });
  await tick();
  assert.equal(page.element('site').hidden, false);
  page.calls[1].respond({ ok: true });
  assert.equal(page.click('docs', { ctrlKey: true }), false);
  assert.equal(page.click('docs'), true);
  assert.equal(page.location.pathname, '/admin/docs');
  page.calls[2].respond({ platform: 'makers', poll_trigger_url: 'local-test' });
  await tick();
  assert.equal(page.element('docs').hidden, false);
  page.location.pathname = '/admin';
  page.window.events.popstate();
  assert.equal(page.element('docs').hidden, true);
  page.calls[3].respond({ config: { merchant_name: '本地店铺' } });
  await tick();
  assert.equal(page.element('#site-merchant-name').value, '本地店铺');
  assert.deepEqual(page.calls.map(({ method, url }) => [method, url]), [
    ['GET', '/admin/api/site'], ['GET', '/admin/api/version'],
    ['GET', '/admin/api/site?view=docs'], ['GET', '/admin/api/site'],
  ]);
});

test('切换栏目取消慢响应，返回旧栏目时不会把上次读取结果写入新表单', async () => {
  const page = dashboard('/admin/site');
  page.click('plugins');
  assert.equal(page.calls[0].signal.aborted, true);
  page.click('site');
  assert.equal(page.calls[1].signal.aborted, true);
  page.calls[2].respond({ config: { merchant_name: '新值' } });
  await tick();
  page.calls[0].respond({ config: { merchant_name: '过期值' } });
  page.calls[1].respond({ results: [] });
  await tick();
  assert.equal(page.element('#site-merchant-name').value, '新值');
  assert.equal(page.element('plugins').hidden, true);
  assert.equal(page.element('site').hidden, false);
});

test('状态轮询在隐藏、请求未完成时跳过，离开栏目时取消定时器和在途请求', async () => {
  const page = dashboard('/admin/status');
  page.calls[0].respond();
  await tick();
  page.calls[1].respond({ ok: true });
  const [poll] = page.timers;
  page.document.hidden = true;
  await poll();
  assert.equal(page.calls.length, 2);
  page.document.hidden = false;
  page.document.events.visibilitychange();
  await poll();
  assert.equal(page.calls.length, 3);
  assert.equal(page.click('channels'), true);
  assert.equal(page.timers.size, 0);
  assert.equal(page.calls[2].signal.aborted, true);
  page.calls[2].respond();
  page.calls[3].respond({ results: [] });
  await tick();
  assert.equal(page.element('status').hidden, true);
  assert.equal(page.element('channels').hidden, false);
});
