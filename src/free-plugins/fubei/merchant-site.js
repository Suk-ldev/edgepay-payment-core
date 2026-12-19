/**
 * 付呗商户后台。旧 e 站（e.51fubei.com 登录页 + /Login/handle + DataTables 流水）
 * 2026-12 已下线；码牌流水改走 b 站 uni 网关（见 gateway-site.js）。本文件保留
 * 旧查询窗口/记录归一化的字段映射——新接口的响应行结构与之兼容后仍复用。
 */

import { queryOrderList } from './gateway-site.js';
import { epochSeconds, fubeiPayType, formatShanghai, moneyToFen } from './shared.js';

export function buildWorkerFubeiQuery(orders, nowSeconds = Math.floor(Date.now() / 1_000)) {
  const created = orders
    .map((order) => epochSeconds(order.created_at ?? order.request_at))
    .filter((value) => value !== null);
  const earliest = created.length ? Math.min(...created) : nowSeconds - 300;
  const window = {
    start: Math.max(nowSeconds - 86_400, earliest - 300),
    end: nowSeconds + 60,
  };
  return { window };
}

export function normalizeWorkerFubeiRecords(rows, terminalNo = '') {
  const terminal = String(terminalNo ?? '').trim();
  const stats = {
    raw: Array.isArray(rows) ? rows.length : 0,
    successful: 0,
    terminal: 0,
    normalized: 0,
  };
  const records = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (String(row?.pay_status ?? '') !== '1' || String(row?.type ?? '1') !== '1') continue;
    stats.successful += 1;
    const deviceNo = String(row?.device_no ?? '').trim();
    if (terminal && deviceNo !== terminal) continue;
    stats.terminal += 1;
    const orderNo = String(row?.order_sn ?? row?.trade_no ?? '').trim();
    const payType = fubeiPayType(row?.pay_type);
    const amountFen = moneyToFen(row?.order_sumprice);
    const paidAt = epochSeconds(row?.pay_time ?? row?.create_time);
    if (!orderNo || !payType || !Number.isSafeInteger(amountFen) || amountFen <= 0 || paidAt === null) continue;
    records.push({
      order_no: orderNo.slice(0, 64),
      pay_type: payType,
      price: (amountFen / 100).toFixed(2),
      paid_at: paidAt,
      channel: deviceNo || String(row?.store_id ?? ''),
      merchant_no: String(row?.store_id ?? ''),
      store_id: String(row?.store_id ?? ''),
      terminal_no: deviceNo,
      merchant_name: String(row?.store_name ?? row?.merchant_name ?? ''),
      merchant_order_no: String(row?.merchant_order_sn ?? ''),
    });
    stats.normalized += 1;
  }
  return { records, stats };
}

/**
 * 查一轮 b 站（新版）流水。旧 e 站接口已下线（2026-12），码牌流水改走
 * gateway-site.js 的 uni 网关。登录会话（access_token）由外部提供——新版登录
 * 强制滑块，插件不自己登录；state 里没有有效会话时报「需要重新登录」。
 * state 只认 uni 这一项；调用方负责把它并回插件的整份登录态，
 * 别把收款单模式的会话冲掉。
 */
export async function queryWorkerFubei(account, state = {}, fetchImpl = null) {
  const config = account.config ?? {};
  const terminal = String(config.receipt_terminal_no ?? '').trim();
  const session = state.uni ?? {};
  const accessToken = String(session.access_token ?? '').trim();
  if (!accessToken) {
    throw new Error('付呗登录会话缺失：新版商户后台登录需要滑块验证，请在插件配置里重新保存登录会话');
  }
  const { window } = buildWorkerFubeiQuery(account.orders);
  const { rows, auth } = await queryOrderList({
    startSeconds: window.start,
    endSeconds: window.end,
    fetchImpl,
    cookie: '',
    accessToken,
    authToken: String(session.auth_token ?? ''),
    authExpiration: Number(session.auth_expiration ?? 0),
  });
  const { records, stats } = normalizeWorkerFubeiRecords(rows, terminal);
  return {
    records,
    state: {
      uni: {
        ...session,
        auth_token: auth.authToken,
        auth_expiration: auth.authExpiration,
        updated_at: new Date().toISOString(),
      },
    },
    details: {
      ...stats,
      gateway: 'b',
      window_start: new Date(window.start * 1_000).toISOString(),
      window_end: new Date(window.end * 1_000).toISOString(),
    },
  };
}
