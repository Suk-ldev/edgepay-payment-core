// 只在管理台查询和公开只读接口统计数据库。共享绑定不挂状态，
// 没有用到数据库的静态资源和支付回调也不必包装 DB。
const READ_PATHS = new Set([
  '/api/home', '/api/contact', '/api/cashier/context', '/api/cashier/pay-order-status',
]);

class TimedStatement {
  constructor(db, statement) {
    this.db = db;
    this.statement = statement;
  }

  bind(...values) { return new TimedStatement(this.db, this.statement.bind(...values)); }
  first(...args) { return this.db.measure(this.statement, 'first', args); }
  all() { return this.db.measure(this.statement, 'all', []); }
  run() { return this.db.measure(this.statement, 'run', []); }
  raw(...args) { return this.db.measure(this.statement, 'raw', args); }
}

class TimedDatabase {
  constructor(database) {
    this.database = database;
    this.active = 0;
    this.duration = 0;
    this.calls = 0;
  }

  prepare(sql) { return new TimedStatement(this, this.database.prepare(sql)); }

  batch(statements) {
    // D1 和 Makers 都需要本库原始语句对象，整批只记一次往返。
    const originals = statements.map((item) => item instanceof TimedStatement ? item.statement : item);
    return this.measure(this.database, 'batch', [originals]);
  }

  async measure(target, method, args) {
    // 并行请求只累计至少一个操作尚在等待的时间段。
    if (this.active++ === 0) this.since = Date.now();
    try {
      return await target[method](...args);
    } finally {
      this.calls += 1;
      if (--this.active === 0) this.duration += Math.max(0, Date.now() - this.since);
    }
  }
}

// 请求级计时对象不能用作跨请求配置缓存的 WeakMap 键。
export function databaseCacheKey(db) {
  return db instanceof TimedDatabase ? db.database : db;
}

export function timeDatabase(request, env) {
  if (request.method !== 'GET' || !env.DB || !request.url.includes('/api/')) return null;
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith('/admin/api/') && !READ_PATHS.has(pathname)) return null;
  const db = new TimedDatabase(env.DB);
  env.DB = db; // 仅传入 withRuntime 创建的请求副本
  return db;
}

export function withServerTiming(response, startedAt, db) {
  const elapsed = Math.max(0, Date.now() - startedAt);
  let value = `worker;dur=${elapsed}`;
  if (db && response.status === 200) {
    value += `, db;dur=${Math.min(db.duration, elapsed)};desc="${db.calls}"`;
  }
  // 原位添加头，保留流、Cookie 和缓存语义。Response.redirect 的头是只读的。
  try {
    response.headers.append('Server-Timing', value);
  } catch {
    if (response.body !== null || !response.headers.has('location')) return response;
    response = new Response(null, response);
    response.headers.append('Server-Timing', value);
  }
  return response;
}
