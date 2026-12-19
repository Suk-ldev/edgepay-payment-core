import assert from 'node:assert/strict';
import test from 'node:test';
import {
  solveAcwChallenge, uniSignature, gatewaySign, queryOrderList, DEFAULT_GATEWAY_BASE_URL,
} from '../src/free-plugins/fubei/gateway-site.js';

// 用真实抓包留下的挑战页结构做夹具（脱敏：arg1 换成假值，解果用固定串）。
// 真实页面的脚本尾部会调用 reload(...)，reload 里 setCookie('acw_sc__v2', 结果)。
const CHALLENGE_HTML = [
  '<textarea id="renderData" style="display:none">{"l1":"var arg1=\'5c0ba5df17a99ea2deadbeefdeadbeefdeadbeef\';", "l2":"POST"}</textarea>',
  '<script>function getRenderData(){return document.getElementById("renderData").innerHTML}var renderData=JSON.parse(getRenderData()),arg1=renderData.l1.slice(10,60);function setCookie(e,r){document.cookie=e+"="+r+";path=/"}function reload(e){setCookie("acw_sc__v2",e)}reload("1234cf0d46-fixturevalue")</script>',
].join('');

test('solveAcwChallenge 解出 acw_sc__v2 cookie', () => {
  const cookie = solveAcwChallenge(CHALLENGE_HTML);
  assert.match(cookie ?? '', /^acw_sc__v2=.+/u);
});

test('solveAcwChallenge 对非挑战页返回 null', () => {
  assert.equal(solveAcwChallenge('{"errorCode":"9997","errorMsg":"接口不存在"}'), null);
  assert.equal(solveAcwChallenge(''), null);
});

test('uniSignature 与前端算法一致（md5(JSON.stringify(data)+salt)）', () => {
  const data = { a: 1, b: 'x' };
  // 与独立实现对照，钉住字段顺序不改（JSON.stringify 顺序敏感）。
  assert.equal(uniSignature(data), '7b20cc48e14b834455f89dd31d3732e1');
});

test('gatewaySign 与收款单模式的实现同构', async () => {
  const { gatewaySign: receiptSign } = await import('../src/free-plugins/fubei/receipt-site.js');
  assert.equal(gatewaySign('m', '{}'), await receiptSign('m', '{}'));
});

test('queryOrderList 对 22001 报「登录态已失效」并带 code', async () => {
  const calls = [];
  const gatewayError = JSON.stringify({ errorCode: '22001', errorMsg: '令牌为空,请重新登录后再试', success: false });
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), body: String(options.body ?? '') });
    // 第一次命中 WAF 挑战页，重放后返回 22001 业务 JSON。
    if (calls.length === 1) {
      return new Response(CHALLENGE_HTML, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    return new Response(gatewayError, { status: 200, headers: { 'content-type': 'application/json' } });
  };
  await assert.rejects(
    queryOrderList({ startSeconds: 1_800_000_000, endSeconds: 1_800_003_600, fetchImpl }),
    (error) => error.code === '22001' && /令牌为空/u.test(error.message),
  );
  // 无登录令牌时第一跳是 uni 网关的授权刷新，同样要过 WAF 后重放。
  assert.equal(calls.length, 2, 'WAF 挑战后应重放一次');
  assert.match(calls[0].url, /\/uni\/gateway$/u);
  assert.match(JSON.parse(calls[0].body).sourceAuthToken, /^$/u);
  assert.match(calls[1].url, /\/uni\/gateway$/u);
});
