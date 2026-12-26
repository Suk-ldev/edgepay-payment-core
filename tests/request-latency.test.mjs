import assert from 'node:assert/strict';
import test from 'node:test';
import { createAdminSession } from '../src/admin-auth.js';
import { encryptSetting } from '../src/runtime-settings.js';
import { createTestWorker } from './helpers/worker.mjs';

function fixture() {
  const worker = createTestWorker();
  const settings = new Map();
  const reads = [];
  let outstanding = 0;
  let parallel = 0;
  const env = {
    ADMIN_TOKEN: crypto.randomUUID(),
    POLL_TRIGGER_TOKEN: 'original',
    DB: {
      prepare(sql) {
        return {
          bind(key) {
            return {
              async first() {
                assert.match(sql, /SELECT value_text FROM runtime_settings/u);
                reads.push(key);
                parallel = Math.max(parallel, ++outstanding);
                await Promise.resolve();
                outstanding -= 1;
                return settings.has(key) ? { value_text: settings.get(key) } : null;
              },
            };
          },
        };
      },
    },
  };
  const get = (path, headers) => worker.fetch(new Request('https://pay.example' + path, { headers }), env, {});
  return { env, get, settings, reads, parallel: () => parallel };
}

test('冷启动时页面、验证码和静态资源不等待 D1，后台会话和受保护模板仍隔离', async () => {
  const { env, get, reads } = fixture();
  for (const path of ['/', '/admin', '/admin/', '/admin/login', '/admin/captcha', '/health',
    '/styles.css', '/app.js', '/favicon.svg', '/cashier/123', '/payment/p_demo', '/contact']) {
    assert.equal((await get(path)).status, 200, path);
  }
  for (const path of ['/dashboard.html', '/admin-login.html', '/missing']) {
    assert.equal((await get(path)).status, 404, path);
  }
  assert.equal((await get('/admin/site')).status, 303);
  assert.equal((await get('/admin/api/site')).status, 401);
  const cookie = (await createAdminSession(env)).split(';')[0];
  for (const path of ['/admin', '/admin/', '/admin/site', '/admin/orders']) {
    const response = await get(path, { cookie });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(await response.text(), /id="site-form"/u);
  }
  assert.deepEqual(reads, []);
});

test('登录页一次返回样式、交互和本次验证码，刷新仍生成独立的证明', async () => {
  const { get } = fixture();
  const cookies = new Set();
  for (const path of ['/admin', '/admin/login?error=1']) {
    const response = await get(path, { 'if-none-match': '*' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('etag'), null);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const cookie = response.headers.get('set-cookie');
    assert.match(cookie, /^admin_captcha=.*HttpOnly; Secure; SameSite=Strict/u);
    cookies.add(cookie);
    const html = await response.text();
    assert.match(html, /<style>/u);
    assert.match(html, /function refreshCaptcha/u);
    assert.match(html, /<img src="data:image\/svg\+xml;base64,/u);
    assert.doesNotMatch(html, /<script [^>]*src=|rel="stylesheet"|id="site-form"/u);
  }
  const refresh = await get('/admin/captcha?refresh=1');
  assert.match(refresh.headers.get('content-type'), /image\/svg/u);
  cookies.add(refresh.headers.get('set-cookie'));
  assert.equal(cookies.size, 3);
});

test('收银台设置并行读取密钥和站点配置，文档页只加载轮换后的地址', async () => {
  for (const docs of [true, false]) {
    const { env, get, settings, reads, parallel } = fixture();
    settings.set('security_keys', await encryptSetting({ poll: { current: 'rotated' } }, env.ADMIN_TOKEN, 'security_keys'));
    settings.set('site_config', JSON.stringify({ merchant_name: '测试商户' }));
    const cookie = (await createAdminSession(env)).split(';')[0];
    const response = await get('/admin/api/site' + (docs ? '?view=docs' : ''), { cookie });
    const payload = await response.json();
    assert.equal(new URL(payload.poll_trigger_url).searchParams.get('token'), 'rotated');
    assert.equal(new URL(payload.tick_trigger_url).searchParams.get('token'), 'rotated');
    if (docs) {
      assert.equal('config' in payload, false);
      assert.ok(payload.plugin_docs.some(({ code, docs }) => code === 'fubei_receipt' && docs));
      assert.deepEqual(Object.keys(payload.plugin_docs[0]).sort(), ['code', 'docs', 'name']);
      assert.deepEqual(reads, ['security_keys']);
    } else {
      assert.equal(payload.config.merchant_name, '测试商户');
      assert.equal(parallel(), 2);
    }
  }
});
