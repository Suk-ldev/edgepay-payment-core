import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const [app, dashboard, login] = await Promise.all(['app.js', 'dashboard.html', 'admin-login.js']
  .map((name) => readFile(new URL('../public/' + name, import.meta.url), 'utf8')));
const header = dashboard.match(/<script>([\s\S]+?)<\/script>/u)[1];
const requests = app.slice(app.indexOf('async function request('), app.indexOf('const VERSION_UPDATE_SNOOZE_COOKIE'));
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fixture() {
  const calls = [];
  const timers = new Map();
  const context = vm.createContext({
    window: {}, location: { pathname: '/admin/site', replace(path) { this.redirect = path; } },
    AbortController, Date: { now: () => now },
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    fetch(path, options) {
      const attempt = Promise.withResolvers();
      options.signal.addEventListener('abort', () => attempt.reject(options.signal.reason));
      calls.push({ path, ...options, ...attempt });
      return attempt.promise;
    },
  });
  let now = 0;
  vm.runInContext(requests, context);
  return {
    context, calls, timers,
    preload() { vm.runInContext(header, context); },
    start(elapsed, signal) {
      now += elapsed;
      const initial = context.window.edgepayInitialRead;
      return context.request(initial.path, { signal, initial });
    },
  };
}

test('预读、静态资源加载和一次网络回退合用 45 秒，回退不重置计时', async () => {
  for (const failure of ['gateway', 'network', 'truncated']) {
    const f = fixture();
    f.preload();
    assert.deepEqual([...f.timers.values()], [45_000]);
    const pending = f.start(34_000);
    if (failure === 'network') f.calls[0].reject(new Error('network'));
    else f.calls[0].resolve(new Response('{', { status: failure === 'gateway' ? 502 : 200 }));
    await tick();
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[1].signal, f.calls[0].signal);
    assert.deepEqual([...f.timers.values()], [11_000]);
    [...f.timers.keys()][0]();
    await assert.rejects(pending, /请求超时/u);
    assert.equal(f.timers.size, 0);
    assert.equal(f.calls.length, 2);
  }
});

test('模块接管前已超时、切页、登录失效都不会额外读取数据', async () => {
  const f = fixture();
  f.preload();
  [...f.timers.keys()][0]();
  await assert.rejects(f.start(50_000), /请求超时/u);
  assert.equal(f.calls.length, 1);
  assert.equal(f.timers.size, 0);
  const g = fixture();
  g.preload();
  const navigation = new AbortController();
  const pending = g.start(500, navigation.signal);
  navigation.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(g.calls.length, 1);
  const h = fixture();
  h.preload();
  h.calls[0].resolve(new Response(null, { status: 401 }));
  await assert.rejects(h.start(1500), /unauthorized/u);
  assert.equal(h.context.location.redirect, '/admin/login');
  assert.equal(h.calls.length, 1);
});

test('写操作遇到断网、网关错误或不完整响应时，永远只提交一次', async () => {
  for (const method of ['POST', 'PUT', 'DELETE']) {
    for (const error of ['gateway', 'network', 'truncated']) {
      const f = fixture();
      const pending = f.context.request('/admin/api/example', { method, body: '{}' });
      if (error === 'network') f.calls[0].reject(new Error('network'));
      else f.calls[0].resolve(new Response('{', { status: error === 'gateway' ? 502 : 200 }));
      await assert.rejects(pending);
      assert.equal(f.calls.length, 1);
      assert.equal(f.timers.size, 0);
      assert.equal(vm.runInContext('pendingActions', f.context), 0);
    }
  }
});

test('只在正常填写时预取两份带指纹的公开文件，省流量和锁定时不发起请求', async () => {
  const { fetchBundledAsset } = await import('../src/bundled-assets.js');
  const html = await (await fetchBundledAsset(new Request('https://example.test/admin-login.html'))).text();
  const shell = await (await fetchBundledAsset(new Request('https://example.test/dashboard.html'))).text();
  const dataset = {
    dashboardScript: html.match(/data-dashboard-script="(\/app\.js\?v=[a-f0-9]{12})"/u)[1],
    dashboardStyle: html.match(/data-dashboard-style="(\/styles\.css\?v=[a-f0-9]{12})"/u)[1],
  };
  for (const href of Object.values(dataset)) assert.ok(shell.includes('"' + href + '"'));
  for (const mode of ['normal', 'save', 'locked']) {
    const links = [];
    const form = Object.assign(new EventTarget(), { dataset });
    const element = Object.assign(new EventTarget(), { setAttribute() {}, classList: { add() {} } });
    vm.runInNewContext(login, {
      document: {
        querySelector: (selector) => selector === '.ui-login-form' ? form : element,
        createElement(type) { assert.equal(type, 'link'); return {}; },
        head: { append: (link) => links.push(link) },
      },
      navigator: { connection: { saveData: mode === 'save' } },
      location: { search: mode === 'locked' ? '?locked=120' : '' }, URLSearchParams,
    });
    assert.equal(links.length, 0);
    form.dispatchEvent(new Event('input'));
    form.dispatchEvent(new Event('input'));
    assert.deepEqual(links.map((l) => l.href), mode === 'normal' ? [dataset.dashboardStyle, dataset.dashboardScript] : []);
    assert.ok(links.every((l) => l.rel === 'prefetch' && l.fetchPriority === 'low'));
  }
});
