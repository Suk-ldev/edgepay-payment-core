import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createAdminSession } from '../src/admin-auth.js';
import { createTestWorker } from './helpers/worker.mjs';

const origin = 'https://example.test';
const summary = '/admin/api/site?view=summary';
const images = '/admin/api/site?view=images';

async function fixture(t, values) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE runtime_settings(setting_key TEXT PRIMARY KEY, value_text TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const save = (value) => db.prepare("INSERT OR REPLACE INTO runtime_settings VALUES ('site_config', ?, 'now')").run(JSON.stringify(value));
  const stored = () => JSON.parse(db.prepare("SELECT value_text FROM runtime_settings WHERE setting_key = 'site_config'").get().value_text);
  if (values) save(values);
  const rows = [];
  const env = {
    ADMIN_TOKEN: crypto.randomUUID(),
    DB: {
      prepare(sql) {
        const statement = db.prepare(sql);
        return { bind: (...params) => ({
          async first() {
            const row = statement.get(...params);
            rows.push({ key: params[0], size: JSON.stringify(row ?? {}).length });
            return row ?? null;
          },
          async run() { return { meta: statement.run(...params) }; },
        }) };
      },
    },
  };
  const cookie = (await createAdminSession(env)).split(';')[0];
  const worker = createTestWorker();
  const api = (path, body, auth = true) => worker.fetch(new Request(origin + path, {
    method: body ? 'PUT' : 'GET',
    headers: { origin, ...(auth ? { cookie } : {}), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }), env, {});
  return { api, env, rows, save, stored };
}

test('站点摘要只读一行小结果，不传图片和轮询地址。旧接口与客服页仍能取回完整图片', async (t) => {
  const data = {
    merchant_name: '商户',
    contact_avatar_image: 'data:image/png;base64,' + 'A'.repeat(200_000),
    contact_qrcode_image: 'data:image/webp;base64,' + 'B'.repeat(400_000),
  };
  const { api, rows, save, stored } = await fixture(t, data);
  for (const path of [summary, images]) assert.equal((await api(path, undefined, false)).status, 401);
  assert.equal((await api(summary, { merchant_name: '拒绝' }, false)).status, 401);
  assert.equal(rows.length, 0);
  const result = await (await api(summary)).json();
  assert.equal(JSON.stringify(result).length < 1024, true);
  assert.equal(result.config.merchant_name, data.merchant_name);
  assert.equal(result.config.contact_avatar_image, undefined);
  assert.equal(result.poll_trigger_url, undefined);
  assert.deepEqual(result.contact_images, { contact_avatar_image: true, contact_qrcode_image: true });
  await api(summary);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].key, 'site_config');
  assert.ok(rows[0].size < 256);
  const preview = await (await api(images)).json();
  assert.deepEqual(Object.keys(preview.config).sort(), Object.keys(result.contact_images).sort());
  assert.equal(preview.config.contact_avatar_image, data.contact_avatar_image);
  assert.equal((await (await api('/api/contact', undefined, false)).json()).config.qrcode_image, data.contact_qrcode_image);
  assert.equal((await (await api('/admin/api/site')).json()).config.contact_avatar_image, data.contact_avatar_image);

  // 另一请求已替换头像。本次只保存文字，即使本地缓存中还有旧图片也不能覆盖新值。
  const latest = { ...data, contact_avatar_image: '/avatar.png', other: '保留旧字段' };
  save(latest);
  const before = rows.length;
  const updated = await (await api(summary, { merchant_name: '新名字' })).json();
  assert.equal(updated.ok, true);
  assert.equal(updated.config.merchant_name, '新名字');
  assert.deepEqual(stored(), { ...latest, merchant_name: '新名字' });
  assert.equal(rows.length, before + 1);
  assert.ok(rows.at(-1).size < 256);
  assert.equal((await (await api(images)).json()).config.contact_avatar_image, latest.contact_avatar_image);
  assert.equal((await (await api(summary)).json()).config.merchant_name, '新名字');
  const cleared = await (await api(summary, { contact_qrcode_image: '' })).json();
  assert.deepEqual(cleared.contact_images, { contact_avatar_image: true, contact_qrcode_image: false });
  assert.equal(stored().contact_qrcode_image, '');
  const old = stored();
  assert.equal((await api(summary, { contact_avatar_image: 'https://example.test/invalid' })).status, 400);
  assert.deepEqual(stored(), old);
});

test('新库、旧库和环境变量中的默认图片均能正确显示或清除，旧版完整保存会清除摘要缓存', async (t) => {
  const { api, env, stored } = await fixture(t);
  env.CONTACT_AVATAR_IMAGE = '/default-avatar.png';
  env.CONTACT_QRCODE_IMAGE = '/contact/default-qrcode.png';
  const empty = await (await api(summary)).json();
  assert.deepEqual(empty.contact_images, { contact_avatar_image: true, contact_qrcode_image: false });
  const saved = await (await api(summary, { merchant_name: '新增', contact_enabled: false })).json();
  assert.equal(saved.config.contact_enabled, false);
  assert.deepEqual(saved.contact_images, empty.contact_images);
  assert.equal(stored().merchant_name, '新增');
  await api(summary);
  const full = await api('/admin/api/site', { merchant_name: '原版', contact_qrcode_image: '/qrcode.png' });
  assert.equal(full.status, 200);
  const result = await (await api(summary)).json();
  assert.equal(result.config.merchant_name, '原版');
  assert.deepEqual(result.contact_images, { contact_avatar_image: false, contact_qrcode_image: true });
});
