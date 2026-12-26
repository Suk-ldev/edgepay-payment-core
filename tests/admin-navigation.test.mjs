import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const script = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const html = await readFile(new URL('../public/dashboard.html', import.meta.url), 'utf8');
const head = html.match(/<script>([\s\S]+?)<\/script>/u)[1];
const tick = () => new Promise((resolve) => setImmediate(resolve));

// 运行整个后台入口，记录真实的 fetch、侧栏事件、浏览器历史和定时器。所有数据都在内存中。
function dashboard(path = '/admin/', { preload = true } = {}) {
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
  const siteForm = element('#site-form');
  siteForm.contains = (node) => node.id.startsWith('#site-form');
  function image(key) {
    const container = siteForm.querySelector(`[data-image-upload="${key}"]`);
    container.dataset.imageUpload = key;
    container.dataset.imageKind = key === 'contact_avatar_image' ? 'avatar' : 'qrcode';
    return container;
  }
  const observers = new Set();
  const context = vm.createContext({
    document, window, location, history: { pushState(_state, _title, url) { location.href = url; } },
    AbortController, URLSearchParams, atob,
    FormData: class {
      get(key) {
        return key.endsWith('_image') ? image(key).querySelector('input[type="hidden"]').value : '';
      }
    },
    IntersectionObserver: class {
      constructor(callback) { this.callback = callback; }
      observe() { observers.add(this); }
      disconnect() { observers.delete(this); }
    },
    setTimeout() {}, clearTimeout() {},
    setInterval(callback) { timers.add(callback); return callback; },
    clearInterval(callback) { timers.delete(callback); },
    fetch(url, { signal, method, body }) {
      return new Promise((resolve, reject) => calls.push({
        url, signal, method: method ?? 'GET', body: body && JSON.parse(body), reject,
        respond: (body = {}, status = 200) => resolve(Response.json(body, { status })),
      }));
    },
  });
  if (preload) vm.runInContext(head, context);
  const earlyCount = calls.length;
  vm.runInContext(script, context);
  function click(name, event = {}) {
    let intercepted = false;
    element('link-' + name).events.click({ button: 0, preventDefault() { intercepted = true; }, ...event });
    return intercepted;
  }
  return {
    calls, timers, element, click, location, window, document, earlyCount, image,
    scrollToImages() { for (const observer of [...observers]) observer.callback([{ isIntersecting: true }]); },
    edit(key, value) { context.editImage(image(key), value); },
    submit() { return siteForm.events.submit({ preventDefault() {} }); },
  };
}

test('八栏首屏请求在样式之前发起，主脚本只接管一次', () => {
  assert.ok(html.indexOf(head) < html.indexOf('rel="stylesheet"'));
  for (const key of ['', '/', '/site', '/docs', '/plugins', '/channels', '/orders', '/alerts', '/keys', '/status']) {
    const page = dashboard('/admin' + key);
    assert.equal(page.earlyCount, 1, key);
    assert.equal(page.calls.length, 1, key);
    assert.equal(page.calls[0].signal.aborted, false, key);
    assert.equal(page.window.edgepayInitialRead, undefined, key);
  }
});

test('提前读取网络失败自动退回普通 GET，禁用内联脚本也能加载', async () => {
  for (const preload of [true, false]) {
    const page = dashboard('/admin/site', { preload });
    if (preload) page.calls[0].reject(new Error('network'));
    await tick();
    assert.equal(page.calls.length, preload ? 2 : 1);
    page.calls.at(-1).respond({ config: { merchant_name: '已恢复' } });
    await tick();
    assert.equal(page.element('#site-merchant-name').value, '已恢复');
  }
});

test('短时间切换栏目只读取目标 API，浏览器回退也重新读取，修饰键保留原生行为', async () => {
  const page = dashboard();
  assert.equal(page.calls[0].url, '/admin/api/site?view=summary');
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
    ['GET', '/admin/api/site?view=summary'], ['GET', '/admin/api/version'],
    ['GET', '/admin/api/site?view=docs'], ['GET', '/admin/api/site?view=summary'],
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

const avatar = 'contact_avatar_image';
const qr = 'contact_qrcode_image';
const summary = { config: { merchant_name: '测试商户' }, contact_images: { [avatar]: true, [qr]: true } };

async function sitePage(payload = summary) {
  const page = dashboard('/admin/site');
  page.calls[0].respond(payload);
  await tick();
  page.calls[1].respond({ ok: true });
  return page;
}

function assertImagePayload(call, images) {
  assert.equal(call.method, 'PUT');
  assert.equal(call.url, '/admin/api/site?view=summary');
  const fields = Object.entries(call.body).filter(([key]) => key.endsWith('_image'));
  assert.deepEqual(Object.fromEntries(fields), images);
}

test('预览进入视口才合并读图，加载失败仍可保存文字；无图时不发请求', async () => {
  const empty = await sitePage({ config: {}, contact_images: { [avatar]: false, [qr]: false } });
  empty.scrollToImages();
  assert.equal(empty.calls.length, 2);
  const page = await sitePage();
  assert.equal(page.calls.length, 2);
  page.scrollToImages();
  page.scrollToImages();
  assert.equal(page.calls.length, 3);
  assert.equal(page.calls[2].url, '/admin/api/site?view=images');
  page.calls[2].respond({}, 503);
  await tick();
  assert.equal(page.image(qr).querySelector('[data-retry-preview]').disabled, false);
  const saving = page.submit();
  assertImagePayload(page.calls[3], {});
  page.calls[3].respond(summary);
  await saving;
  assert.equal(page.calls.length, 4);
});

test('上传和清空只提交明确修改的字段，慢预览不能冲掉新值，保存失败后仍可重试', async () => {
  const page = await sitePage();
  page.scrollToImages();
  page.edit(avatar, 'new-avatar');
  const saving = page.submit();
  assertImagePayload(page.calls[3], { [avatar]: 'new-avatar' });
  page.calls[3].respond(summary);
  await saving;
  page.calls[2].respond({ config: { [avatar]: 'old-avatar', [qr]: 'old-qr' } });
  await tick();
  assert.equal(page.image(avatar).querySelector('input[type="hidden"]').value, 'new-avatar');
  assert.equal(page.image(qr).querySelector('input[type="hidden"]').value, 'old-qr');
  page.edit(qr, '');
  for (const status of [500, 200]) {
    const attempt = page.submit();
    assertImagePayload(page.calls.at(-1), { [qr]: '' });
    page.calls.at(-1).respond(summary, status);
    await attempt;
  }
  const unchanged = page.submit();
  assertImagePayload(page.calls.at(-1), {});
  page.calls.at(-1).respond(summary);
  await unchanged;
});

test('切页取消未完成的预览，旧请求不回填后续打开的表单', async () => {
  const page = await sitePage();
  page.scrollToImages();
  assert.equal(page.click('plugins'), true);
  assert.equal(page.calls[2].signal.aborted, true);
  page.click('site');
  page.calls.at(-1).respond({ config: {}, contact_images: {} });
  await tick();
  page.calls[2].respond({ config: { [avatar]: '过期头像', [qr]: '过期码' } });
  await tick();
  assert.equal(page.image(avatar).querySelector('input[type="hidden"]').value, '');
});

test('旧版返回完整配置时，保存必须原样带回未修改的图片', async () => {
  const complete = { config: { [avatar]: 'old-avatar', [qr]: 'old-qr' } };
  const page = await sitePage(complete);
  page.scrollToImages();
  assert.equal(page.calls.length, 2);
  const saving = page.submit();
  assertImagePayload(page.calls[2], complete.config);
  page.calls[2].respond(complete);
  await saving;
});
