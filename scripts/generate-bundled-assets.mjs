import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../public/', import.meta.url));
const output = fileURLToPath(new URL('../src/bundled-assets.js', import.meta.url));
const checkOnly = process.argv.includes('--check');

const MIME_TYPES = Object.freeze({
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.webp': 'image/webp',
});

const TEXT_EXTENSIONS = new Set(['.css', '.html', '.js', '.json', '.svg']);

async function filesIn(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await filesIn(full));
    else if (entry.isFile()) result.push(full);
  }
  return result;
}

function jsString(value) {
  return JSON.stringify(value).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * 给 HTML 里引用的静态资源打上内容指纹。
 *
 * 资源是 public, max-age=3600，HTML 是 no-store。以前 dashboard.html 直接写
 * /app.js，升级完 HTML 立刻是新的、app.js 却还能在浏览器里旧一个小时——
 * 后台会出现"新功能死活不出现"，只能让人手动硬刷新。
 *
 * 指纹取自文件内容，所以内容不变就不会变，改一个字节就换一个 URL。
 * 资源查表用的是 pathname，查询串不参与，服务端不需要跟着改。
 */
function fingerprintHtmlReferences(html, assets) {
  let result = html;
  // 长路径先替换，避免短路径把长路径的前缀先吃掉。
  const ordered = [...assets.entries()].sort((left, right) => right[0].length - left[0].length);
  for (const [assetPath, hash] of ordered) {
    const pattern = new RegExp(`(["'])${escapeRegExp(assetPath)}(?:\\?[^"']*)?\\1`, 'gu');
    result = result.replaceAll(pattern, `$1${assetPath}?v=${hash.slice(0, 12)}$1`);
  }
  return result;
}

/**
 * 资源响应逻辑。原样写进生成文件，所以这里是字符串而不是函数。
 *
 * 两件事以前没做，代价都落在付款人身上：
 *
 * 1. 设了 ETag 却从不看 `if-none-match`。浏览器缓存过期后带着 ETag 回来复验，
 *    仍然被回了整整一份 —— 收银台那个 206 KB 的 cashier.js 每小时重下一次。
 *    注意 Cloudflare 压缩过的响应会把 ETag 弱化成 `W/"..."` 再发给浏览器，
 *    浏览器原样带回来，所以比对前要把 `W/` 前缀剥掉，否则永远匹配不上。
 * 2. 带内容指纹的 URL 只给了 max-age=3600。指纹就是内容哈希，改一个字节就换一个
 *    URL（见 fingerprintHtmlReferences），这种 URL 本来就该 immutable ——
 *    只有 `?v=` 与资源自身哈希对得上时才给，避免手敲的查询串骗到一年缓存。
 *
 * HTML 仍然 no-store：它是指纹的来源，必须每次都拿最新的。
 */
const ASSET_RESPONDER = `export async function fetchBundledAsset(request){
  const method=String(request.method||'GET').toUpperCase();
  if(!['GET','HEAD'].includes(method))return new Response('method_not_allowed',{status:405});
  const url=new URL(request.url);
  const asset=ASSETS[url.pathname];
  if(!asset)return new Response('not_found',{status:404,headers:{'cache-control':'no-store'}});
  const etag='"'+asset.sha256+'"';
  const immutable=url.searchParams.get('v')===asset.sha256.slice(0,12);
  const headers={
    'content-type':asset.type,
    'x-content-type-options':'nosniff',
    etag,
    'cache-control':asset.type.startsWith('text/html')
      ?'no-store'
      :(immutable?'public, max-age=31536000, immutable':'public, max-age=3600'),
  };
  const conditional=String(request.headers.get('if-none-match')||'');
  if(conditional&&conditional.split(',').some(candidate=>{
    const value=candidate.trim().replace(/^W\\//,'');
    return value==='*'||value===etag;
  }))return new Response(null,{status:304,headers});
  return new Response(method==='HEAD'?null:(asset.text??binary(asset.base64)),{status:200,headers});
}
`;

export async function generateBundledAssets(transform) {
  const rows = [];
  const sources = await filesIn(root);
  sources.sort((left, right) => left.localeCompare(right, 'en'));

  // 先把非 HTML 资源的内容指纹算出来，HTML 里的引用才有东西可写。
  const fingerprints = new Map();
  const contents = new Map();
  for (const full of sources) {
    const extension = path.extname(full).toLowerCase();
    if (extension === '.html') continue;
    const relative = `/${path.relative(root, full).replaceAll('\\', '/')}`;
    const source = await readFile(full);
    const bytes = transform ? await transform(relative, source) : source;
    contents.set(relative, bytes);
    fingerprints.set(relative, createHash('sha256').update(bytes).digest('hex'));
  }

  for (const full of sources) {
    const relative = `/${path.relative(root, full).replaceAll('\\', '/')}`;
    const extension = path.extname(full).toLowerCase();
    let bytes = contents.get(relative) ?? await readFile(full);
    if (extension === '.html') {
      let html = bytes.toString('utf8');
      if (relative === '/admin-login.html') {
        // 刷新验证码、密码显隐和错误提示只需要这一小段脚本，慢连接下随表单一次送达。
        const script = contents.get('/admin-login.js').toString('utf8');
        if (/<\/script/iu.test(script)) throw new Error('登录脚本含有 HTML 结束标签');
        html = html.replace('<script type="module" src="/admin-login.js"></script>',
          () => `<script type="module">${script}</script>`);
      }
      bytes = Buffer.from(fingerprintHtmlReferences(html, fingerprints), 'utf8');
    }
    const type = MIME_TYPES[extension] ?? 'application/octet-stream';
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (TEXT_EXTENSIONS.has(extension)) {
      rows.push(`  ${jsString(relative)}:{type:${jsString(type)},text:${jsString(bytes.toString('utf8'))},sha256:${jsString(hash)}}`);
    } else {
      rows.push(`  ${jsString(relative)}:{type:${jsString(type)},base64:${jsString(bytes.toString('base64'))},sha256:${jsString(hash)}}`);
    }
  }
  return `// Generated by scripts/generate-bundled-assets.mjs. Do not edit by hand.\n`
    + `const ASSETS=Object.freeze({\n${rows.join(',\n')}\n});\n`
    + `const binaryCache=new Map();\n`
    + `function binary(value){if(binaryCache.has(value))return binaryCache.get(value);const raw=atob(value);const bytes=new Uint8Array(raw.length);for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);binaryCache.set(value,bytes);return bytes}\n`
    + `export const BUNDLED_ASSET_PATHS=Object.freeze(Object.keys(ASSETS));\n`
    + ASSET_RESPONDER;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const generated = await generateBundledAssets();
  if (checkOnly) {
    const current = await readFile(output, 'utf8').catch(() => '');
    if (current !== generated) {
      console.error('src/bundled-assets.js 与 public/ 不一致；先运行 npm run assets:build');
      process.exit(1);
    }
  } else {
    await writeFile(output, generated, 'utf8');
  }
}
