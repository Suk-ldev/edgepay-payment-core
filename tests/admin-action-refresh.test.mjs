import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import vm from 'node:vm';
import { createAdminSession } from '../src/admin-auth.js';
import { encryptSetting } from '../src/runtime-settings.js';
import { createTestWorker } from './helpers/worker.mjs';

const script = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const schema = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
const marker = '__edgepay_asset_v1__';
const image = 'data:image/png;base64,' + 'Q'.repeat(8_000);
const code = 'wxpay_receipt~2';

async function pluginApi(t, allowed = true) {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  database.exec(schema);
  const env = {
    ADMIN_TOKEN: crypto.randomUUID(),
    DB: {
      prepare(sql) {
        const statement = database.prepare(sql);
        return {
          bind(...args) {
            return {
              async first() { return statement.get(...args); },
              async all() { return { results: statement.all(...args) }; },
              async run() { return { meta: statement.run(...args) }; },
            };
          },
        };
      },
    },
  };
  const config = {
    [code]: { enabled: false, sms_forwarder_secret: 'local-test', receipt_qrcode_image: image },
    wxpay_receipt: { sms_forwarder_secret: 'local-test' },
  };
  database.prepare("INSERT INTO runtime_settings VALUES ('plugin_config', ?, '2026-01-01')")
    .run(await encryptSetting(config, env.ADMIN_TOKEN, 'plugin_config'));
  const cookie = (await createAdminSession(env)).split(';', 1)[0];
  const worker = createTestWorker({ license: { async state() { return { plugins: allowed ? ['wxpay_receipt'] : [] }; } } });
  const origin = 'https://pay.example';
  return async (path, data) => worker.fetch(new Request(origin + '/admin/api/plugins' + path, {
    headers: { cookie, origin, 'content-type': 'application/json' },
    ...(data ? { method: 'PUT', body: JSON.stringify(data) } : {}),
  }), env, { waitUntil() {} });
}

test('副本保存后返回公开列表行，保留旧版内联图片，空字段不因占位符变为已配置', async (t) => {
  const api = await pluginApi(t);
  const values = { receipt_qrcode_image: marker };
  const saved = await (await api('', { plugin_code: code, instance_name: '备用账号', values })).json();
  const summary = await (await api('?view=summary')).json();
  assert.deepEqual(saved.plugin, summary.results.find((row) => row.code === code));
  assert.equal(saved.plugin.name, '备用账号');
  assert.equal(saved.plugin.licensed, true);
  assert.equal(saved.plugin.installed, true);
  assert.equal(saved.plugin.enabled, false);
  assert.equal(saved.plugin.configured, true);
  assert.equal('fields' in saved.plugin, false);
  assert.deepEqual(summary.forms, []);
  assert.ok(!JSON.stringify(summary).includes(image));
  assert.ok(!JSON.stringify(saved).includes('local-test'));

  const detail = await (await api('?plugin_code=' + code)).json();
  assert.equal(detail.form.fields.find((field) => field.key === 'receipt_qrcode_image').value, image);
  const missing = await (await api('', { plugin_code: 'wxpay_receipt', values })).json();
  assert.equal(missing.plugin.configured, false);
  const cleared = await (await api('', { plugin_code: code, values: { receipt_qrcode_image: '' } })).json();
  assert.equal(cleared.plugin.configured, false);
  const denied = await pluginApi(t, false);
  assert.equal((await denied('', { plugin_code: code, values })).status, 403);
});

function pluginEditor(request) {
  const form = { code, fields: [
    { key: 'qr', type: 'image', value: image },
    { key: 'choices', type: 'multiselect' },
    { key: 'secret', type: 'password', secret: true },
  ] };
  const context = vm.createContext({
    pluginForm: { elements: { namedItem: () => ({ value: '副本' }) }, querySelector: () => ({}) },
    pluginForms: [form], pluginEditorSequence: 0, activePluginCode: code,
    pluginsState: [{ code: 'wxpay_receipt' }, { code, enabled: false, licensed: true }],
    FormData: class {
      get(key) { return key === 'qr' ? image : ''; }
      getAll() { return ['one', 'two']; }
    },
    request, showNotice() {}, renderPlugins() {},
    renderPluginEditor(updated) { context.rendered = updated; },
    async load({ keepEditor }) { context.fallback = keepEditor; },
  });
  vm.runInContext(script.slice(script.indexOf('async function refreshPluginRow('), script.indexOf('function openPluginDuplicate(')), context);
  vm.runInContext(script.slice(script.indexOf('async function setPluginEnabled('), script.indexOf('async function saveChannels(')), context);
  return context;
}

test('配置保存和启停各发一次 PUT，仅更新目标副本，表单保留图片和服务器动态字段', async () => {
  const calls = [];
  const editor = pluginEditor(async (path, options) => {
    const data = JSON.parse(options.body);
    calls.push({ path, method: options.method, ...data });
    return {
      plugin: { code, licensed: true, installed: true, enabled: data.enabled ?? false, name: '副本' },
      form: { code, name: '副本', fields: [
        { key: 'qr', type: 'image', value: marker },
        { key: 'dynamic', type: 'number', value: 3 },
      ] },
    };
  });
  await editor.savePlugin({ preventDefault() {} });
  assert.equal(editor.fallback, undefined);
  assert.deepEqual(calls[0], {
    path: '/admin/api/plugins', method: 'PUT', plugin_code: code, instance_name: '副本',
    values: { choices: ['one', 'two'], secret: '' },
  });
  assert.equal(editor.rendered.fields[0].value, image);
  assert.equal(editor.rendered.fields[1].key, 'dynamic');
  await editor.setPluginEnabled(code, true, {});
  assert.equal(editor.fallback, undefined);
  assert.equal(calls.length, 2);
  assert.equal(editor.pluginsState[0].code, 'wxpay_receipt');
  assert.equal(editor.pluginsState[1].licensed, true);
  assert.equal(editor.pluginsState[1].enabled, true);
  assert.equal('fields' in editor.pluginsState[1], false);
});

test('旧服务器缺少列表权益时重新读摘要，延迟响应不重开已收起的表单', async () => {
  const editor = pluginEditor(async () => {
    editor.pluginEditorSequence += 1;
    return { plugin: { code }, form: { code, fields: [] } };
  });
  await editor.savePlugin({ preventDefault() {} });
  assert.equal(editor.fallback, true);
  assert.equal(editor.rendered, undefined);
});

test('密钥轮换和撤销使用 POST 返回的状态，仅旧服务器补查；撤销后按钮保持禁用', async () => {
  for (const legacy of [true, false]) {
    const calls = [];
    const elements = new Map();
    const element = (key) => {
      if (!elements.has(key)) elements.set(key, {
        querySelector: (selector) => element(key + selector), classList: { toggle() {} },
      });
      return elements.get(key);
    };
    const keys = { epay: { configured: true }, watcher: { configured: false }, poll: { configured: false } };
    const context = vm.createContext({
      document: { querySelector: element }, confirm: () => true, keyResultDialog: { showModal() {} },
      dateTime: String, showNotice() {},
      async request(_url, options) {
        calls.push(options?.method ?? 'GET');
        if (!options) return { keys };
        const { action } = JSON.parse(options.body);
        keys.epay.previous_valid_until = action === 'rotate' ? '2099-01-01' : '';
        return { keys: legacy ? undefined : keys, result: { value: 'local-key' } };
      },
    });
    vm.runInContext(script.slice(script.indexOf('const KEY_CODES'), script.indexOf('async function copyValue(')), context);
    const card = element('[data-key-card="epay"]');
    const revoke = card.querySelector('[data-revoke-key]');
    await context.rotateKey('epay', card.querySelector('[data-rotate-key]'));
    assert.equal(element('#key-result-value').value, 'local-key');
    assert.equal(revoke.disabled, false);
    await context.revokePreviousKey('epay', revoke);
    assert.equal(revoke.disabled, true);
    assert.deepEqual(calls, legacy ? ['POST', 'GET', 'POST', 'GET'] : ['POST', 'POST']);
  }
});
