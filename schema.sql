PRAGMA foreign_keys = ON;

-- 单租户：没有 merchants、plugin configs、routes、ledger、settlement 或 Redis 任务表。
CREATE TABLE IF NOT EXISTS payment_attempts (
  payment_no TEXT PRIMARY KEY,
  external_order_no TEXT NOT NULL UNIQUE,
  plugin_code TEXT NOT NULL,
  expected_amount_fen INTEGER NOT NULL CHECK (expected_amount_fen > 0),
  currency TEXT NOT NULL DEFAULT 'CNY',
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'PAYING', 'PAID', 'CLOSED', 'EXPIRED', 'FAILED')),
  notify_url TEXT NOT NULL DEFAULT '',
  provider_trade_no TEXT NOT NULL DEFAULT '',
  paid_at TEXT,
  expires_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_payment_attempts_plugin_status_expire
  ON payment_attempts(plugin_code, status, expires_at);

-- 过期扫描（expireDuePayments）按 status + expires_at 取，不带 plugin_code，
-- 上面那条索引的前导列用不上，只能全表扫。订单表只增不减，扫描成本一直在涨。
CREATE INDEX IF NOT EXISTS idx_payment_attempts_status_expire
  ON payment_attempts(status, expires_at);

-- 后台默认从最新订单开始分页，直接按索引读取当前页。
CREATE INDEX IF NOT EXISTS idx_payment_attempts_created
  ON payment_attempts(created_at DESC);

-- 收款信号先以 source + event_id 去重；任何重复投递都不会重复改变订单状态。
CREATE TABLE IF NOT EXISTS receipt_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  event_id TEXT NOT NULL,
  payment_no TEXT NOT NULL DEFAULT '',
  provider_trade_no TEXT NOT NULL DEFAULT '',
  amount_fen INTEGER NOT NULL,
  received_at TEXT NOT NULL,
  processed_at TEXT,
  state TEXT NOT NULL CHECK (state IN ('RECEIVED', 'PROCESSED', 'REJECTED')),
  reason TEXT NOT NULL DEFAULT '',
  raw_json TEXT NOT NULL,
  UNIQUE(source, event_id)
);

CREATE INDEX IF NOT EXISTS idx_receipt_events_payment_no ON receipt_events(payment_no);

-- D1 自身保存通知重试状态，Cron Trigger 只扫描这一张小表。
CREATE TABLE IF NOT EXISTS notification_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_no TEXT NOT NULL UNIQUE,
  notify_url TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'SENDING', 'RETRY', 'SENT', 'GAVE_UP')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error TEXT NOT NULL DEFAULT '',
  sent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(payment_no) REFERENCES payment_attempts(payment_no)
);

CREATE INDEX IF NOT EXISTS idx_notification_tasks_due
  ON notification_tasks(status, next_attempt_at);

-- 管理台可编辑配置只占用现有 D1 的两行：插件配置为 AES-GCM 密文，
-- 通道路由为非敏感 JSON。没有新增 KV、Queue 或独立数据库服务。
CREATE TABLE IF NOT EXISTS runtime_settings (
  setting_key TEXT PRIMARY KEY,
  value_text TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 单租户没有商户资金账本；冻结记录只用于阻止补单、查单、通知和退款等高风险后台动作。
CREATE TABLE IF NOT EXISTS order_controls (
  payment_no TEXT PRIMARY KEY,
  is_frozen INTEGER NOT NULL DEFAULT 0 CHECK (is_frozen IN (0, 1)),
  freeze_reason TEXT NOT NULL DEFAULT '',
  frozen_at TEXT,
  unfreeze_reason TEXT NOT NULL DEFAULT '',
  unfrozen_at TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(payment_no) REFERENCES payment_attempts(payment_no)
);

-- 保留原后台的支付单操作审计；不保存管理员密码或支付密钥。
CREATE TABLE IF NOT EXISTS order_operation_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_no TEXT NOT NULL,
  action TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  result_status TEXT NOT NULL,
  result_message TEXT NOT NULL DEFAULT '',
  result_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  FOREIGN KEY(payment_no) REFERENCES payment_attempts(payment_no)
);

CREATE INDEX IF NOT EXISTS idx_order_operation_logs_payment
  ON order_operation_logs(payment_no, created_at);

-- API 退款和手动退款共用退款单；CREATED/PROCESSING/SUCCEEDED 金额会占用可退余额，
-- 避免并发部分退款累计超过原支付金额。
CREATE TABLE IF NOT EXISTS refund_orders (
  refund_no TEXT PRIMARY KEY,
  merchant_refund_no TEXT NOT NULL DEFAULT '',
  payment_no TEXT NOT NULL,
  refund_amount_fen INTEGER NOT NULL CHECK (refund_amount_fen > 0),
  method TEXT NOT NULL CHECK (method IN ('API', 'MANUAL')),
  status TEXT NOT NULL CHECK (status IN ('CREATED', 'PROCESSING', 'SUCCEEDED', 'FAILED', 'CLOSED')),
  provider_refund_no TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  provider_result_json TEXT NOT NULL DEFAULT '{}',
  last_error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  FOREIGN KEY(payment_no) REFERENCES payment_attempts(payment_no)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_refund_orders_merchant_no
  ON refund_orders(merchant_refund_no)
  WHERE merchant_refund_no <> '';

CREATE INDEX IF NOT EXISTS idx_refund_orders_payment_status
  ON refund_orders(payment_no, status, created_at);

-- 管理后台按来源地址累计登录失败次数。只保存带 ADMIN_TOKEN 的 HMAC 标识，
-- 不保存原始 IP、账号、密码或验证码。连续失败 7 次后冻结 10 分钟。
CREATE TABLE IF NOT EXISTS admin_login_limits (
  identity_hash TEXT PRIMARY KEY,
  failure_count INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_login_limits_updated
  ON admin_login_limits(updated_at);

-- 数据迁移（可重复执行）：订单里内联的收款码图片换成占位符。
-- 早先每笔收款码订单都在 presentation.pay_params.qrcode_image 复制一份插件配置里的
-- 收款码（一两百 KB），订单列表、状态轮询这些 SELECT * 都得拖着它走。现在订单只存
-- 占位符，出站时按插件配置补回。D1 单条语句有时长上限，每次升级最多换 2000 行，
-- 剩下的下次升级接着换。json_valid 放在 CASE 里先判，坏 JSON 不会让整个升级失败。
UPDATE payment_attempts
SET metadata_json = json_set(metadata_json, '$.presentation.pay_params.qrcode_image', '__edgepay_asset_v1__')
WHERE payment_no IN (
  SELECT payment_no FROM payment_attempts
  WHERE length(metadata_json) > 4096
    AND CASE WHEN json_valid(metadata_json)
      THEN json_extract(metadata_json, '$.presentation.pay_params.qrcode_image') LIKE 'data:%'
      ELSE 0 END
  ORDER BY created_at DESC
  LIMIT 2000
);
