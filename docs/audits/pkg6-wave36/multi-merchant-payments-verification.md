# PKG-6 Wave 36 (`TASK-207A · E313–E318`) 验证报告 — 多商户 Stripe 实例治理、历史账户路由与分商户对账

- **任务编号**：`TASK-207A`（`PKG-6 · E313–E318`）
- **前置已核**：`TASK-178`、`TASK-229A`、`TASK-180`、`TASK-238A`、`TASK-177`
- **基线提交（回退锚点）**：`2b56ee2a9c628e02a16ca905c7b50fddbb5553cf`（`main`）
- **权威依据**：`01-116` 指令 §25/§55/§108.2、`FINAL-05`、`AT-17`、`AT-18`、`F04`、`R12`、`T06`–`T09`、`T34`–`T35`、`T44`–`T45`

---

## 1. Pre-044 隔离备份恢复演练与空库迁验证明

1. **Pre-044 隔离备份恢复演练**（`scripts/pre-migration-backup-restore.mjs` on `qcw_test`）：
   - `ok: true`
   - `git_sha: 2b56ee2a9c628e02a16ca905c7b50fddbb5553cf`
   - `migrations_verified: 43`
   - `immutable_triggers_verified: 5`
   - `dump_bytes: 3036207`
   - `dump_sha256: bc15964de8ebf1a320c2237e5c24940df1d429c973585a6be364599cc13d1c0e`
   - `manifest_sha256: a65f6c484bae519464c16ee001a12699edc9df7eae8637e4647a67fdbf950ef7`
   - `corrupt_backup_rejected: true`
   - `rpo_seconds: 1`, `rto_ms: 7337`
   - `all_assertions_passed: true`

2. **空库 `001`–`044` 顺序迁移、关系约束与不可变触发器实测**（`qcw_t207a_empty`，`EMPTY_DB_044_PASS`，已清理）：
   - 顺序应用 `001`–`044`（历史迁移 `001`–`043` 零改动）并执行 `psql -v ON_ERROR_STOP=1 -f docs/contracts/verify.sql` 全量通过。
   - 实证 `trg_payments_merchant_immutable`（两次 SQLSTATE `55000` 拦截）：严禁修改已绑定的 `payments.merchant_instance_id` 与 `payments.legal_entity_id`。

---

## 2. 核心交付清单

- **数据库增量迁移**：
  - [044_multi_merchant_payments_and_routing.sql](../../packages/db/migrations/044_multi_merchant_payments_and_routing.sql)：新增 `merchant_instance_secrets`（支持 `active` / `rotating_grace` / `rotated` / `revoked` 与 `grace_until`）、扩展 `merchant_instances`（`webhook_endpoint_path`、`webhook_verified_at`、健康探测摘要与 `capabilities`）、扩展 `payments` / `refunds` / `payment_events` / `payment_disputes` / `payment_settlements` 永久归属列（`merchant_instance_id`、`legal_entity_id`、加密 30 天保留原始 webhook 载荷 `encrypted_raw_payload` + `raw_payload_expires_at` 及 `manual_followup_required`），并加装 `trg_payments_merchant_immutable`。
- **多商户密钥Vault、路由与分商户对账**：
  - [payment-merchants.ts](../../packages/core/payment-merchants.ts)：实现单商户 AES-256-GCM 凭证保存/带宽限期轮换（`rotating_grace`）/吊销、严格 Stripe 密钥格式正则校验、`listWebhookVerificationCandidates`、主用实例切换与旧主用降级（`legacy_only`/`paused`/`retired`）及在途债务影响评估（`computeImpactCounts`）、安全退场守卫（未强制且存在未决结账/退款/争议/未结算款项时拒绝 `409 MERCHANT_HAS_OPEN_OBLIGATIONS`）、按商户连通性探测（仅实时校验实际启用实例）、分商户汇总与公式注入防护 CSV 导出（使用 `paymentGrossCents`）、30 天过期原始 webhook 清理（含 `payments.reconcile` 权限与 15m MFA）以及仅限 `NODE_ENV === "test"` 的 `registerStripeClientFactory` 测试夹具。
- **交易、结算、权限、路由与治理打通**：
  - [payments.ts](../../packages/core/payments.ts)：新下单绑定当前主用商户（`merchant_instance_id` + `legal_entity_id`）；历史遗留 `merchant_instance_id IS NULL` 在途会话恢复严格保留 `legacy_global`（绝不被新主用商户劫持）；`verifyStripeWithContext` 与 `stripeEvent` 严格校验签名+环境+`evt.account === external_account_id`（`409 MERCHANT_ACCOUNT_MISMATCH`）+防跨商户伪造回调（`409 MERCHANT_INSTANCE_MISMATCH` 且先提交事件/审计再拒绝）、`rotating_grace` 窗口验签与 30 天密文原始载荷落库；退款/收据/结账过期严格路由至原商户，原商户密钥吊销或不可用时标记 `manual_followup_required = true` 并开立 `payment_refund` 工单，绝不跨商户借用密钥或伪造成功。
  - [stripe-settlements.ts](../../packages/core/stripe-settlements.ts)：结算出箱调度与入账严格按 `payment.merchant_instance_id` 路由原商户密钥并将 `merchant_instance_id`/`legal_entity_id` 写入 `payment_settlements`。
  - [payment-providers.ts](../../packages/core/payment-providers.ts)：保留 `core.openapi.yaml` 严格响应契约（`reconcileStripeStatus` 等）、PayPal 手动保持默认关闭且不阻断 Stripe 主用、`executeManualRefund` 支持财务在 15m MFA 下手工清结 `manual_followup_required = true` 的退场商户 Stripe 退款并清除标记（非后续跟进活跃 Stripe 退款仍拒绝 `400 USE_STRIPE_REFUND`）。
  - [integrations.ts](../../packages/core/integrations.ts)、[integrations-admin.ts](../../packages/core/integrations-admin.ts) & [legal-merchants.ts](../../packages/core/legal-merchants.ts)：`stripeSettingsFromDb`、`listActiveSecretNames` 与 `testProviderConnection` 原生识别主用 `accepting_new` Stripe 商户密库凭证（无需双写 `integration_secrets`）；旧路径 `/staff/admin/merchant-instances/:id/status` 同步补齐 `payments.configure` 与 `MERCHANT_HAS_OPEN_OBLIGATIONS` 守卫。
  - [authz-contract.ts](../../packages/core/authz-contract.ts)、[messages.ts](../../packages/core/i18n/messages.ts)、[http.ts](../../packages/core/http.ts)：新增 `payments.read` / `payments.configure` / `payments.reconcile` 与 5 组双语错误码；交付 `/webhooks/stripe`、`/webhooks/stripe/:instanceCode` 与 `/staff/admin/payments/merchants*`、`reconciliation-by-merchant(.csv)`、`webhooks/purge-expired` 路由。
- **管理后台页面 (`PAGE-M46`) 与自动化集成测试**：
  - [admin-payments-hub.tsx](../../app/admin-payments-hub.tsx) & [admin-integrations.tsx](../../app/admin-integrations.tsx)：交付 `AdminPaymentsMerchantsHub` 多商户实例列表、密钥掩码管理/Grace 轮换/吊销、健康探针、主用切换影响与分商户对账视图。
  - [pkg6-wave36-multi-merchant-payments.test.mts](../../tests/pkg6-wave36-multi-merchant-payments.test.mts)（及 [package.json](../../package.json) 注册）：`T36-1` 至 `T36-6` 完整验证双商户隔离夹具、宽限期密钥轮换、防跨商户回调攻击（Account/Instance 双拒）、原商户退款/收据/结算/主动对账、退场守卫与 `manual_followup_required` 手工结清闭环、PayPal 默认关闭不阻断、`live` API 切换校验与历史空商户会话不劫持恢复。

---

## 3. 终版宿主机全量验证结果（末次修改后）

- `npm run check`（`tsc --noEmit`）：**0 errors**
- `npm run check:i18n`：**150 fixed keys**（`en-US`/`zh-CN` complete, 0 placeholder mismatches, 16 SEO routes paired）
- `python3 docs/contracts/check.py`：**PASS**（264 tasks: 174 historical + 90 active, E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations；`docs/contracts/*` 与 `67` 项 `L04` 正式门禁零改动）
- `python3 tests/contract-check.test.py`：**16/16 OK**
- `TEST_DATABASE_URL=... npm run test:integration`：**264/264 PASS**（`fail 0`, `skipped 0`, `cancelled 0`, `duration_ms 137922.181084`，含 Wave 36 `7/7` 全绿与 `workflow.test.mts` / `admin-workbench.test.mts` / `round5-payments-ocr.test.mts` 附录 C 全回归）
- `rm -rf .next && QCW_DEMO=0 npx next build`：**Next.js 16.4.5**（Turbopack）生产构建成功（Compiled successfully in 3.7s）

---

## 4. 独立只读审计轨迹

1. **Round 1（`7849ecfc-3436-442e-a491-b86ec2801e54`）— `CHANGES REQUESTED`**：发现 0 P0、1 P1（`executeManualRefund` 拒绝 `manual_followup_required` Stripe 退款导致退场商户退款无法手工结清）与 2 P2（旧路径 `/staff/admin/merchant-instances/:id/status` 绕过开账义务守卫与 `payments.configure`；`stripeSettingsFromDb` `liveEnabled` 仅检查 `integration_secrets`）；全部逐项整改。
2. **Round 2（`693b3fd7-8ebb-40a6-852a-a9efe721d21a`）— `REMEDIATION REQUIRED`**：核验 Round 1 全数闭环无回归，新发现 0 P0、0 P1、2 P2（历史 `merchant_instance_id IS NULL` 在途会话恢复可能落入新主用商户；`integrations-admin.ts` 切换 `live`/校验配置未读取主商户 `merchant_instance_secrets`）及 2 项非阻断优化（`reconcileByMerchant` 使用 `paymentGrossCents`；`purgeExpiredRawWebhookPayloads` 校验 15m MFA）；全部逐项修复并补测。
3. **Round 3 终审（`769551c0-b472-4257-a7ad-cb5ea01f858d`）— `VERDICT: PASS`**：确认 Round 1 与 Round 2 全部 P0/P1/P2 与精细化条目均已彻底解决，历史迁移 `001`–`043`、`docs/contracts/*`、`.env` 与 67 项 `L04` 正式门禁保持零改动（**0 P0 / 0 P1 / 0 P2**）。
