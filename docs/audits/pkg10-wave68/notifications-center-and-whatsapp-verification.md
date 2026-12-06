# PKG-10 Wave 68（TASK-231 · E574–E579 · 完整通知中心与官方 WhatsApp Cloud API 适配）独立核验档案

- **任务编号**：`TASK-231`（PKG-10 Wave 68 · `E574–E579` · COM / NTF 全栈交付）
- **基线与回退点**：`03e705f`（`main`，紧接 `TASK-226` PKG-10 Wave 67）
- **开发状态**：`待验收`（待实机多端通知联动、Meta 真实企业账号/WhatsApp Business 实盘凭据与营业后生产开关门禁）
- **历史保护验证**：`packages/db/migrations/001`–`072`、`docs/contracts/*`、冻结权威文档 `01–116`、`packages/core/portal-routes.ts`（`adminTabs`/`warehouseTabs`）、`packages/core/authz-contract.ts` 与台账 `## L04`（保持 `PRODUCTION_NOT_READY`）零修改。

---

## 1. Pre-073 隔离备份恢复演练与增量迁移

- **Pre-073 隔离备份与恢复演练**：
  - `all_assertions_passed`: `true`
  - `git_sha`: `03e705f2fa58c3539e3db0510f9a9cf666ca4d3a`
  - `migrations_verified`: `72`（`001`–`072`）
  - `immutable_triggers_verified`: `5`
  - `dump_bytes`: `3975104`
  - `dump_sha256`: `9ebd2cace973ba5c8e4bd5bba2eb6c5b082e17ff1f0bd915bd43636a66a2a530`
  - `manifest_sha256`: `886eb26104ea1fdc8606d3c546be57e642b82c1361600e2a2c00f385a6a680d9`
  - `corrupt_backup_rejected`: `true`
  - `rpo_seconds`: `1`
  - `rto_ms`: `3399`
- **增量迁移 `packages/db/migrations/073_notifications_rules_scheduled_and_whatsapp.sql`**：
  - 向 `integration_providers` 注册 `'whatsapp_cloud'`（`enabled = false`、`requires_icp = false`、`config.no_icp_required = true`）。
  - 向 `notification_templates` 补齐 Wave 68 双语模板（`billing.payment_reminder`、`order.inspection_started`、`qa.return_rejected`、`dispatch.unlocked`、`staff.task_assigned`、`device.critical_fault`、`system.announcement`）。
  - 新建：
    - `notification_automation_rules`：DB 级 SoD（`approved_by IS DISTINCT FROM created_by`）、强制交易规则禁止禁用（`NOT (is_mandatory_transactional AND enabled = false)`）与 `guard_notification_automation_rules()` `55000` 触发器（防发布后修改、防降级/剥离核心渠道及无替代退役，并预置 5 条规范规则）。
    - `notification_campaigns`：`guard_notification_campaigns()` `55000` 触发器冻结发往/已发快照（文案、`frozen_recipient_ids`、渠道、受众）。
    - `customer_whatsapp_contacts` + 只追加 `whatsapp_consent_events`（`guard_whatsapp_consent_events_append_only()` `55000` 触发器）。
    - `whatsapp_channel_config`（默认预置 `'WHATSAPP-CLOUD-DEFAULT'`，`enabled = false`、`verification_status = 'unconfigured'`、`CHECK (NOT (enabled AND verification_status <> 'verified'))`）。
    - `whatsapp_approved_templates`、`whatsapp_webhook_events`（只追加/不可变 `55000` 触发器）与 `notification_channel_cost_ledger`（强制 `(cost_basis = 'unknown') = (amount_cents IS NULL)` 及只追加 `55000` 触发器）。

---

## 2. E574–E579 实现覆盖摘要

1. **WhatsApp 官方 Cloud API 适配与客户隐私/授权隔离（`packages/core/whatsapp-cloud.ts`）**：
   - E.164 校验规范化并 AES-256-GCM（`seal`/`unseal`）加密存储于独立 `customer_whatsapp_contacts`，与收货/退货通讯录严格隔离且绝不作为下单前提。
   - `SANDBOX-WA-OK` 自助核验仅限 `isDemo()`；更换手机号时原子重置 `verification_status`、`consent_status` 与 24 小时客服窗口，撤销关联排队发送并写入只追加 `whatsapp_consent_events` (`reset_on_phone_change`)。
   - 撤回授权（`withdraw`）立即抑制 `queued`/`deferred`/`unknown` 可选 WhatsApp 投递（`WHATSAPP_CONSENT_WITHDRAWN`），且永不阻断 `in_app` / 事务邮件主路径。
   - 后台配置/密钥/模板需 `super_admin` 或 `notifications.templates` + `requireStaffMfa`；`public_support_contact_enabled` 严格受 `verified` + 非空脱敏客服号门禁约束；模板同步统一归并至 `zh_CN` / `en_US`。
   - 投递严格校核 `enabled` / `verified` / `access_token` / 客户核验 / 同意 / 月预算 / 每分钟频控（超限转 `deferred`）及 APPROVED Meta 模板与 ≤24h 客户入站会话窗口；`is_test` / `sandbox` / `isDemo()` 阻断实时外呼 `graph.facebook.com`；Live 请求由 `dispatchNextQueuedWhatsAppForWorker` 在 `FOR UPDATE OF ncd SKIP LOCKED` 原子认领后**完全脱离数据库事务**执行外呼与落账，未知真实账单写入 `cost_basis = 'unknown'` 与 `amount_cents = NULL`。
   - Meta Webhook：`GET /webhooks/whatsapp` 校验 `verify_token` challenge，`POST /webhooks/whatsapp` 基于 `x-hub-signature-256` 常量时间 HMAC-SHA256 验签与 `event_hash` 幂等去重，执行状态单调秩保护（`read` 不被晚到 `delivered`/`sent` 回退），并刷新入站 24h 窗口。
2. **后台完整通知中心、规则引擎、定时批次与定向/更正/通道重试（`packages/core/notifications-center.ts`, `communications.ts`, `reads.ts`, `email.ts`, `worker.ts`）**：
   - 后台概览严格分离逻辑通知（`notification_masters`）、收件人（`notification_recipients`）、通道投递（`notification_channel_deliveries`）、尝试流水（`notification_delivery_attempts`）、抑制/失败积压及分币种成本台账，不编造已读/点击/成本。
   - 自动化规则遵循草稿 → 第二人审核 + MFA 发布 SoD，保护强制安全与核心交易规则；`emitCommunicationEvent` 运行时读取已发布规则并执行 `stop_conditions`（查 `billing_statements.state` / `inspection_tasks.state`）、按对象合并窗口（`merge_window_minutes`）、每小时限频及合规 WhatsApp 入队。
   - 公告（`announcement`）与全量客群（`all_customers` / `all_staff`）强制要求 `notifications.broadcast` + 发布 MFA，分类人群（`customer_group` / `staff_role_warehouse`）强制显式非空过滤条件防越权绕过；每名收件人生成独立 `notification_masters` / `notification_recipients` 并按偏好语种渲染（互不泄露名单），`explicit_subject`/`explicit_body` 同步驱动真实邮件投递；仅含 `whatsapp` 的活动不向站内 `/me/notifications` 与 `/staff/me/notifications` 收件箱及 `unread_count` 静默注水。
   - 定时批次冻结 `frozen_recipient_ids` 并由 Worker `processDueScheduledCampaigns` 执行，跳过停用账户而不拉入晚注册用户；支持站内信撤回（`retract`）、定向更正重发（`correct`）与按通道精确重试（`retry`，严格执行 `SCOPED_SUPPORT_FILTER_SQL` 与允许重试终态守卫及审计落盘）。
3. **接口、错误码、前端交互与集成回归（`http.ts`, `i18n/messages.ts`, `app/notifications.tsx`, `tests/pkg10-wave68-notifications-center-and-whatsapp.test.mts`）**：
   - 新增 14 条 `/webhooks/whatsapp`、`/me/whatsapp*`、`/staff/admin/notifications/*` 与 `/staff/admin/whatsapp/*` 路由，新增 10 对中英文双语错误码（全库共 **443** 固定键 / 16 SEO 路由），更新客户端 WhatsApp 独立绑定与同意面板及后台通知中心/规则/批次/WhatsApp 管理视图。

---

## 3. 四轮独立只读审计记录

| 轮次 | 独立审查 Subagent Conversation ID | 裁决与要点 |
|---|---|---|
| Round-1 | `91e1db5b-5637-467e-8f7b-4b4b38b8f7ea` | `FAIL (1 P0 / 6 P1 / 4 P2)` — 指出 `customer_group`/`staff_role_warehouse` 无过滤绕过广播权限、强制规则新版本替换缺口、`SANDBOX-WA-OK` 生产漏判与换号残留授权、Live HTTP 事务内调用与 Webhook 乱序回退、模板缺少 MFA、单连接并发查询、越权撤回/重试 `security_alert`、仅 WhatsApp 注水 `in_app`、规则/限流未接通、错误码参数顺序及客服号校验缺口 |
| Round-2 | `7bb5b129-2fc2-48cf-9019-dbbde9885e8d` | `FAIL (0 P0 / 2 P1 / 1 P2)` — 确认 8 项已根因解决；指出模板语种未归并至 `zh_CN`/`en_US`、Worker 认领与 `allowFreeText` 跨事务衔接、`unread_count` 计数残留 |
| Round-3 | `632044b7-bff1-4666-857b-f4d28c7af119` | `FAIL (0 P0 / 0 P1 / 1 P2)` — 确认所有 P0/P1 与全量门禁暴露的 2 处关联问题已修复，指出 `listStaffInbox` 首分支待同步过滤非 `in_app` 投递 |
| **Round-4 (Final)** | `632044b7-bff1-4666-857b-f4d28c7af119` | **`VERDICT: PASS \| 0 P0 / 0 P1 / 0 P2`** — 确认 `listStaffInbox` 与 `evaluateWhatsAppSendEligibility` 语种规范化全部通过且历史边界无改动 |

---

## 4. 全量五阶段 `scripts/gate.sh` 实测证据

最终代码定版后完整执行五阶段统一门禁，全部零报错通过：

1. `scripts/gate.sh python-contracts`：
   - `264 tasks (174 historical + 90 active), E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations`
   - `Ran 16 tests in 5.080s` -> **`OK`**
2. `scripts/gate.sh node-checks`：
   - `tsc --noEmit`: 0 errors
   - `check:i18n`: `i18n CI check OK: 443 fixed keys (en-US/zh-CN complete, 0 placeholder mismatches, 16 SEO routes paired).`
3. `scripts/gate.sh database`（空库 `qcw_gate_w68`）：
   - 依次执行 `001`–`073` 全部成功、`docs/contracts/verify.sql` 通过、`Empty-DB migrations, verify.sql, and exact table/trigger immutability verified.`
4. `scripts/gate.sh build`：
   - `QCW_DEMO=0 npx next build` (`Next.js 16.4.5 Turbopack`) 编译与静态生成 `10/10` 全部成功。
5. `scripts/gate.sh integration`（隔离库 `qcw_test-gate-1796560109-27791`）：
   - `tests 433` | `pass 433` | **`fail 0`** | `cancelled 0` | `skipped 0`（含 `T68-1`–`T68-5` 5/5、`T59-1`–`T59-5`、Round-5 40/40、Wave 21/56/67 与 `workflow.test.mts` 等全部历史套件）。
