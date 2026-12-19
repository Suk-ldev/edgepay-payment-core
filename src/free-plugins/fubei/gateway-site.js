/**
 * 付呗新版商户后台（b.51fubei.com）的交易流水接口。
 *
 * 旧商户后台（e 站登录页 + /Login/handle + DataTables 流水）2026-12 已整体下线；
 * 新版全部走 JSON 网关：
 *   /api/gateway  — college 域（登录、captcha 配置），表单 appid/content/method/version/sign
 *   /uni/gateway  — 交易域（fubei.generalgw.*），JSON body，头带 Signature/Access-Token/
 *                   Authorization/Source，签名 md5(JSON.stringify(data) + salt)
 *
 * b 站前置阿里云 WAF：完整 Chrome UA 放行到挑战页；挑战页自带混淆 JS 在 Node vm
 * 里执行后 setCookie('acw_sc__v2')，带上这个 cookie 才能到业务层。两个网关都要过。
 *
 * 登录的滑块验证码（login.captcha.config: enabled）无法在无头环境完成——调用方
 * 需要提供登录会话（access_token / auth_token）；本模块只负责「过 WAF + 已有令牌
 * 时查流水」，登录由外部完成（见 gateway-login.md 计划）。
 */

import { md5Hex } from '../../epay-v1.js';
import {
  BROWSER_USER_AGENT, CookieJar, fetchWithTimeout, formatShanghai, jsonResponse, safeText,
} from './shared.js';

export const DEFAULT_GATEWAY_BASE_URL = 'https://b.51fubei.com';
const GATEWAY_APPID = 'CASHIER-DIGITAL';
const GATEWAY_VERSION = '1.0.0';
const GATEWAY_SALT = 'fXchxBDq';
// uni/gateway 的签名盐（app bundle：md5(JSON.stringify(data) + "Sn@KLNX2N$dvsvi2")）。
const UNI_SALT = 'Sn@KLNX2N$dvsvi2';
const UNI_SOURCE = 'MERCHANT_WEB';
// uni 网关的业务错误码：登录态相关。
export const UNI_TOKEN_EMPTY = '22001';
// 新版交易流水的成功状态（bundle：A={SUCCESS:1,REFUND:2,PART_REFUND:3}）。
const TRADE_STATUS_SUCCESS = 1;
const ORDER_PAGE_SIZE = 100;
const ORDER_MAX_PAGES = 10;

export async function uniSignature(data) {
  return md5Hex(JSON.stringify(data) + UNI_SALT);
}

export async function gatewaySign(method, content) {
  const fields = { appid: GATEWAY_APPID, content, method, salt: GATEWAY_SALT, version: GATEWAY_VERSION };
  return md5Hex(JSON.stringify(fields).replaceAll('\\', ''));
}

/**
 * 解一次阿里云 WAF 的 acw_sc__v2 挑战，返回可用的 Cookie 头；响应不是挑战页时返回 null。
 *
 * Workers 没有 node:vm，Docker/Worker 两边统一用 new Function 沙箱。挑战页有
 * 两段脚本：小脚本从 #renderData 读种子、定义 getRenderData/renderData/arg1/
 * setCookie/reload；大脚本（约 19KB 混淆）读小脚本留下的**全局**（尤其 window.arg1）
 * 算出 cookie 值，经 window.reload(值)（其内部 setCookie）写回。因此两段脚本
 * 必须共享作用域、且小脚本的产物要挂在 window 上——Workers 的 eval 被禁，
 * 这里用「自己按小脚本语义预置这些全局」替代执行它：
 *   - arg1 = renderData.l1.slice(10, 60)（种子）；
 *   - reload(值) / setCookie(name, 值) 转发到 document.cookie 的 jar。
 * 混淆部分（真正的算法）交给 new Function 跑，浏览器全局全部注入、globalThis
 * 指向沙箱（脚本里有 typeof globalThis 探测）。脚本尾部的兜底分支可能抛错，
 * 不看它是否"跑完"，只看 jar 里有没有解出值。
 */
export function solveAcwChallenge(html) {
  if (!html || !html.includes('acw_sc__v2')) return null;
  const scripts = [...html.matchAll(/<script(?: name="[^"]*")?>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  if (scripts.length < 2) return null;
  const [smallScript, bigScript] = scripts;
  // 挑战脚本引用的浏览器全局必须在注入清单里；缺一个脚本就走不到写 cookie 的分支。
  const textareaMatch = html.match(/<textarea id="renderData"[^>]*>([\s\S]*?)<\/textarea>/);
  if (!textareaMatch) return null;
  let renderData;
  try { renderData = JSON.parse(textareaMatch[1]); } catch { return null; }
  if (!renderData?.l1) return null;

  const jar = new Map();
  const setCookie = (name, value) => {
    jar.set(String(name), String(value ?? '').split(';', 1)[0]);
  };
  const sandbox = {
    document: {
      getElementById: (id) => ({ innerHTML: extractTextarea(html, id) }),
      referrer: '',
      set cookie(value) {
        const first = String(value ?? '').split(';', 1)[0];
        const at = first.indexOf('=');
        if (at > 0) jar.set(first.slice(0, at).trim(), first.slice(at + 1).trim());
      },
      get cookie() {
        return [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
      },
    },
    location: {
      href: `${DEFAULT_GATEWAY_BASE_URL}/`,
      // 大脚本算出结果后调 window.reload(值)；真实浏览器里它跳转回本页带上 cookie，
      // 无头环境直接把值写进 jar，语义一致。
      reload(value) { if (value !== undefined && value !== null && value !== '') setCookie('acw_sc__v2', value); },
    },
    navigator: { userAgent: BROWSER_USER_AGENT, language: 'zh-CN' },
    screen: { width: 1920, height: 1080 },
    history: { length: 1 },
    setTimeout: (fn) => { try { fn(); } catch { /* 挑战脚本里的兜底调用 */ } return 0; },
    setInterval: () => 0,
    XMLHttpRequest: function () {
      this.open = () => {};
      this.send = () => {};
      this.setRequestHeader = () => {};
      this.onreadystatechange = null;
    },
    // —— 小脚本的全局，按其真实语义预置 ——
    arg1: String(renderData.l1).slice(10, 60),
    renderData,
    getRenderData: () => textareaMatch[1],
    setCookie,
    reload(value) { if (value !== undefined && value !== null && value !== '') setCookie('acw_sc__v2', value); },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.top = sandbox;
  sandbox.parent = sandbox;
  sandbox.frames = sandbox;
  const names = Object.keys(sandbox);
  try {
    const runner = new Function(...names, `${bigScript}\n;return void 0;`);
    runner(...names.map((name) => sandbox[name]));
  } catch {
    /* 见上：错误不影响已写上的 cookie */
  }
  const value = jar.get('acw_sc__v2');
  return value ? `acw_sc__v2=${value}` : null;
}

function extractTextarea(html, id) {
  const escaped = id.replaceAll(/[^A-Za-z0-9_-]/gu, '');
  if (escaped !== id) return '';
  const match = html.match(new RegExp(`<textarea[^>]*(?:id|name)="${escaped}"[^>]*>([\\s\\S]*?)</textarea>`));
  return match ? match[1] : '';
}

function wafHeaders(cookie = '') {
  return {
    accept: 'application/json, text/plain, */*',
    'accept-language': 'zh-CN,zh;q=0.9',
    'user-agent': BROWSER_USER_AGENT,
    origin: DEFAULT_GATEWAY_BASE_URL,
    referer: `${DEFAULT_GATEWAY_BASE_URL}/`,
    ...(cookie ? { cookie } : {}),
  };
}

/** POST /api/gateway（college 域，登录 / captcha 配置用）。 */
export async function postApiGateway(method, content, { fetchImpl = null, cookie = '' } = {}) {
  const body = new URLSearchParams({
    appid: GATEWAY_APPID, content, method, version: GATEWAY_VERSION, sign: await gatewaySign(method, content),
  }).toString();
  let response = await fetchWithTimeout(
    `${DEFAULT_GATEWAY_BASE_URL}/api/gateway`,
    { method: 'POST', headers: { ...wafHeaders(cookie), 'content-type': 'application/x-www-form-urlencoded' }, body },
    fetchImpl,
  );
  let text = await response.text();
  // WAF 挑战页 HTTP 200：解 cookie 后原样重放一次。
  const solved = response.ok && response.headers.get('content-type')?.includes('text/html')
    ? solveAcwChallenge(text)
    : null;
  if (solved) {
    response = await fetchWithTimeout(
      `${DEFAULT_GATEWAY_BASE_URL}/api/gateway`,
      { method: 'POST', headers: { ...wafHeaders(solved), 'content-type': 'application/x-www-form-urlencoded' }, body },
      fetchImpl,
    );
    text = await response.text();
  }
  return jsonResponseText(text, `付呗网关 ${method}`);
}

function jsonResponseText(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label}返回的不是 JSON：${safeText(text, 80)}`);
  }
}

/**
 * fubei.generalgw.auth：用登录 accessToken 换 uni 域的 authToken（带 expirationTime）。
 * 与普通业务调用同一个网关、同一套签名，只是不带旧 Authorization。
 */
export async function refreshUniAuth({ fetchImpl = null, cookie = '', accessToken = '' } = {}) {
  const data = { sourceAuthToken: accessToken, source: UNI_SOURCE };
  const headers = {
    ...wafHeaders(cookie),
    'content-type': 'application/json;charset=utf-8',
    source: UNI_SOURCE,
    'Access-Token': accessToken,
    Signature: await uniSignature(data),
  };
  let response = await fetchWithTimeout(
    `${DEFAULT_GATEWAY_BASE_URL}/uni/gateway`,
    { method: 'POST', headers, body: JSON.stringify(data) },
    fetchImpl,
  );
  let text = await response.text();
  const solved = response.ok && response.headers.get('content-type')?.includes('text/html')
    ? solveAcwChallenge(text)
    : null;
  if (solved) {
    headers.cookie = solved;
    response = await fetchWithTimeout(
      `${DEFAULT_GATEWAY_BASE_URL}/uni/gateway`,
      { method: 'POST', headers, body: JSON.stringify(data) },
      fetchImpl,
    );
    text = await response.text();
  }
  return jsonResponseText(text, '付呗授权刷新');
}

/**
 * POST /uni/gateway（交易域，fubei.generalgw.* 用）。
 * access_token 是登录会话（登录发的 accessToken）；auth_token 是 uni 域的授权令牌
 * （fubei.generalgw.auth 用 access_token 换来、带 expirationTime），没有或已过期时
 * 先用 access_token 换一枚。
 */
export async function postUniGateway(data, { fetchImpl = null, cookie = '', accessToken = '', authToken = '', authExpiration = 0 } = {}) {
  let token = authToken;
  let expiration = authExpiration;
  if (!token || (expiration && expiration <= Math.floor(Date.now() / 1_000))) {
    const refreshed = await refreshUniAuth({ fetchImpl, cookie, accessToken });
    if (refreshed?.success !== true || !refreshed.data?.authToken) {
      const error = new Error(`付呗授权刷新失败：${safeText(refreshed?.errorMsg ?? refreshed?.message ?? '未知错误')}`);
      if (refreshed?.errorCode) error.code = String(refreshed.errorCode);
      throw error;
    }
    token = String(refreshed.data.authToken);
    expiration = Number(refreshed.data.expirationTime ?? 0);
  }
  const headers = {
    ...wafHeaders(cookie),
    'content-type': 'application/json;charset=utf-8',
    source: UNI_SOURCE,
    'Access-Token': accessToken,
    Authorization: token,
    Signature: await uniSignature(data),
  };
  let response = await fetchWithTimeout(
    `${DEFAULT_GATEWAY_BASE_URL}/uni/gateway`,
    { method: 'POST', headers, body: JSON.stringify(data) },
    fetchImpl,
  );
  let text = await response.text();
  let solved = response.ok && response.headers.get('content-type')?.includes('text/html')
    ? solveAcwChallenge(text)
    : null;
  if (solved) {
    headers.cookie = solved;
    response = await fetchWithTimeout(
      `${DEFAULT_GATEWAY_BASE_URL}/uni/gateway`,
      { method: 'POST', headers, body: JSON.stringify(data) },
      fetchImpl,
    );
    text = await response.text();
  }
  const result = jsonResponseText(text, '付呗交易网关');
  return { result, authToken: token, authExpiration: expiration };
}

/**
 * fubei.generalgw.order.list 的一页。时间窗与新版后台一致，北京时间字符串。
 * 返回 { rows, total?, auth } —— auth 要并回登录态保存。
 */
export async function queryOrderList({
  startSeconds, endSeconds, page = 1, pageSize = ORDER_PAGE_SIZE,
  fetchImpl = null, cookie = '', accessToken = '', authToken = '', authExpiration = 0,
} = {}) {
  const data = {
    startTime: formatShanghai(startSeconds),
    endTime: formatShanghai(endSeconds),
    page,
    pageSize,
    transactionTimeType: 1,
    bizType: 1,
    tradeTypeList: [],
    tradeStatusList: [TRADE_STATUS_SUCCESS],
    payTypeList: [],
    storeIdList: [],
    searchType: 1,
    search: '',
  };
  const { result, authToken: nextToken, authExpiration: nextExpiration } = await postUniGateway(data, {
    fetchImpl, cookie, accessToken, authToken, authExpiration,
  });
  // 22001 = Access-Token 缺失/失效：明确报给调用方（它要引导重新登录）。
  if (result?.errorCode === UNI_TOKEN_EMPTY) {
    const error = new Error('付呗登录态已失效，需要重新获取登录会话');
    error.code = UNI_TOKEN_EMPTY;
    throw error;
  }
  if (result?.success !== true) {
    throw new Error(`付呗流水查询失败：${safeText(result?.errorMsg ?? result?.message ?? '未知错误')}`);
  }
  const payload = result.data ?? {};
  const rows = payload.list ?? payload.dataList ?? payload.data_list ?? [];
  return {
    rows: Array.isArray(rows) ? rows : [],
    total: Number(payload.total ?? 0),
    auth: { authToken: nextToken, authExpiration: nextExpiration },
  };
}
