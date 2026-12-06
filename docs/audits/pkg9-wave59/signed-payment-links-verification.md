# PKG-9 Wave 59 (`TASK-230` · `E544–E546` · `PAGE-C27`) — 免登录签名限权付款链接与催促自动停发交付验收报告

- **任务编号**：`TASK-230`（`PKG-9 · E544–E546` · `PAGE-C27` · `BILL-02`）
- **权威依据**：`docs/QC_Warehouse_生产级统一重构执行指令_最终完整01-116_AI服务与专业翻译全业务闭环版.md` §63.3（L3628–3634）与 `BILL-02`（L4026）、`docs/开发规格.md` `PAGE-C27`（L2878）
- **基线回退提交**：`524a2e5`（`TASK-229` · `PKG-9 Wave 58`）

## 1. Pre-067 隔离备份恢复演练与增量迁移

- **Pre-067 隔离备份恢复演练**（`SOURCE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" npm run ops:backup-verify`）：
  - `migrations_verified=66`
  - `dump_sha256=e78c5d6a47eb3374d6b20e249e80ba2db47f8fec99711b834cd0d8bb5171d54d`
  - `rpo_seconds=1` · `rto_ms=14216` · `corrupt_backup_rejected=true`
- **增量迁移**：`packages/db/migrations/067_signed_payment_links_and_reminders.sql`（历史 `001`–`066` 与 `docs/contracts/*` 零改动）：
  - `billing_payment_links`：高熵令牌仅存 `token_hash`（SHA-256 hex）、`token_prefix`（哈希前 8 位）与 `token_hmac`（绑定 `id|statement_id|statement_version|org_id|purpose|expires_at`），配同账单单一激活唯一索引、`SQLSTATE '55000'` 禁止删除与密码字段/`expires_at` 不可篡改及 `paid` 终态锁定触发器。
  - `billing_payment_reminders`：结构化分阶段催促调度与停发状态（`stopped_paid` / `stopped_canceled` / `stopped_expired` / `stopped_superseded`），配 `55000` 禁止删除触发器。
  - `public_payment_link_access_log`：限流与安全访问审计表（追加不可改/删 `55000` 触发器）。

## 2. 核心实现与安全隔离

1. **签名令牌与生命周期控制（`packages/core/payment-links.ts` + `packages/core/unified-receivables.ts`）**：
   - `issueSignedPaymentLink` 签发 256 位随机高熵令牌（`randomBytes(32).toString("base64url")`），校验账单状态与底层报价有效期上限，自动作废同账单旧激活链接（`superseded`），明文链接仅在签发响应返回一次，严禁落盘至数据库、`audit_events`、`idempotency_keys` 或 `outbox_events`。
   - 在 `settleSecondaryBillingIntent`、`cancelOrExpireSecondaryStatement` 及 `grantReceivableFreeAuthorization` 事务内同步调用 `invalidatePaymentLinksAndRemindersForStatement`，即时置失效链接并停止全部待发/已入队催促。
   - Worker `executeBillingPaymentReminderOutbox` 投递前二次行锁复核实时账单与报价状态，接入 `billing.payment_reminder` 分类（`billing`）、双语标题/模板与 `/account/billing?statement=...` 跳转。
2. **GET 防扫描与 POST 受控结算（`packages/core/http.ts` + `proxy.ts` + `next.config.ts` + `app/robots.ts` + `app/pay/[token]/page.tsx` + `app/public-pay-client.tsx`）**：
   - `GET /public/pay/{token}`（`handlePublicPaymentLinkSummary`）严格只读，不调用 Stripe、不写支付意图、不消耗链接；响应仅包含账单号、明细摘要、应付总额、有效期、粗粒度目的城市 `destination_city`（剥离收件人、电话与街道地址），严禁越权读取订单报告或账户资料。
   - `POST /public/pay/{token}/checkout`（`handlePublicPaymentLinkCheckout`）强制 `origin_only` CSRF 校验、仅限批准的在线 `stripe` 通道、按 `org -> billing_statements -> billing_payment_links (FOR NO KEY UPDATE)` 规范锁序复用 `initiateSecondaryStatementCheckout`，双击并发复用在途意图不重复建单，且严禁前端 `?checkout=success` 解锁。
   - 防爆破与隐私卫生：`/public/pay/*` 全部 2xx/403/404/409/422/429/500 响应均附带 `Cache-Control: private, no-store`、`Referrer-Policy: no-referrer`、`X-Robots-Tag: noindex, nofollow`；双维度（客户端键 + 单令牌）5 分钟滑动窗口限流并在事务回滚后异步安全记账（避免自死锁）；`proxy.ts` 跳过 `/pay/` 避免令牌流入 `/api/v1/public/route-status` 日志；`next.config.ts` 忽略日志；`app/robots.ts` 禁止抓取 `/pay/`。
3. **测试库分批清理基础设施加固（`tests/_helpers/reset-public-schema.ts`）**：
   - 迁移增至 `067`（332 表 / 924 索引 / 143 函数 / 3,181 约束）后，单事务 `DROP SCHEMA public CASCADE` 超出原版 PostgreSQL 16 默认 `max_locks_per_transaction = 64`（6,400 锁槽）触发 `53200`。新增受 `qcw_test` 正则护栏保护的 `resetTestPublicSchema`（分批清理视图/物化视图及每批 5 表后重建 `public`），不放宽任何断言与门禁脚本。

## 3. 两轮独立只读审计与全量门禁结果

- **Round-1 独立只读审查**（`6edbfdb0-981b-4671-9910-4214dd46fbba`）：报告 `0 P0 / 2 P1 / 4 P2`（`P1-1`: `proxy.ts` 跳过 `/pay/`；`P1-2`: 防 XFF 伪造+双维限流+失败 POST 计数+无死锁回滚后写审计；`P2-1`–`P2-4`: 限定在线 `stripe`、全错误分支隐私头、`billing.payment_reminder` 通知分类与邮件模板、规范锁序及仅存哈希前缀），全部根因整改并补齐回归断言。
- **Round-2 独立只读复审**（`072a83e4-0f03-47af-af3f-41225c9fc2be`）：正式签发 **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。
- **全量统一门禁 `scripts/gate.sh all`**（隔离库 `qcw_gate_w59` + `qcw_test-gate-*`，退出码 `0`）：
  - `python-contracts`：`264` 任务、`67` 生产门禁、`16/16` 负向回归通过。
  - `node-checks`：`tsc --noEmit` 0 错误、`check:i18n` `381` 固定键（`en-US`/`zh-CN` 完整、16 SEO 对通过）。
  - `database`：空库 `001`–`067` 顺序迁移、`docs/contracts/verify.sql` 与不可变触发器校验通过。
  - `build`：`QCW_DEMO=0 npx next build` 成功（`/pay/[token]` 无路由冲突）。
  - `integration`：**388/388 PASS**（0 fail / 0 skip），含 `tests/pkg9-wave59-signed-payment-links.test.mts`（`T59-1`–`T59-5` 全部通过）。

> **门禁声明**：本报告仅记录 `TASK-230` 隔离开发与门禁交付事实，不签署任何 `L04` 生产放行门禁（保持 `PRODUCTION_NOT_READY`）。
