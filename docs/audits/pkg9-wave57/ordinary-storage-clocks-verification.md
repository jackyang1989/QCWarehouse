# PKG-9 Wave 57 (`TASK-227 · E520–E524`) 独立交付与验证归档

- **任务范围**：普通仓储义务及自动计时（政策快照版本化与 SoD 发布、正式 QA 报告可访问后 15 自然日免费保管、客户等待与平台延迟暂停、按件/按箱/按实测体积/特殊人工报价互斥计费段、24h 周期费用计提与漏跑补偿、60 天人工复核标记、双语公开规则页 `/storage` & `/zh/storage`、`PAGE-C13` `/orders/:id/storage` 与 `PAGE-M26` `/admin/storage-policy`）。
- **对应权威条款**：`§64`（`64.1–64.6`）、`§90.3`、`§98`；`STG-01–03`、`PUB-10`、`PAGE-W12`、`PAGE-C13`、`PAGE-M26`。

## 1. 数据库与迁移演进（Pre-065 + Empty-DB 001–065）

1. **Pre-065 隔离备份恢复演练**：
   - 执行命令：`SOURCE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" npm run ops:backup-verify`
   - 结果：`PASS`（`migrations_verified=64`，`dump_sha256=e410a1d1341bbd96d72f7905522913f5ae886a47b8333d33be24daef1bf7ba75`，`rpo_seconds=0`，`rto_ms=2554`，`corrupt_backup_rejected=true`）。
2. **新增严格增量迁移**：[`065_ordinary_storage_policies_clocks_and_accruals.sql`](../../../packages/db/migrations/065_ordinary_storage_policies_clocks_and_accruals.sql)
   - 新增 6 张表：`storage_policy_versions`、`storage_custody_clocks`、`storage_clock_events`、`storage_billing_segments`、`storage_fee_accruals`、`storage_reminder_dispatches`。
   - 保护不变量：历史迁移 `001–064` 与 `docs/contracts/*` 零改动；全 6 张表配备 `ERRCODE = '55000'` 不可变/只追加触发器（`guard_storage_custody_clocks()` 允许已停止时钟受限追加事后豁免 `waived_cents`，并锁定 `locked_policy_snapshot`、历史 `free_window_days`、其余停止字段不变量及唯一活动计费段约束 `uq_storage_billing_segments_active`）。
   - 空库门禁：`GATE_DATABASE_URL=... bash scripts/gate.sh database`（`001–065` + `docs/contracts/verify.sql` + 不可变触发器检查）全部通过。

## 2. 核心实现与审计闭环亮点

- **领域引擎**：[`packages/core/ordinary-storage.ts`](../../../packages/core/ordinary-storage.ts)
  - `buildLockedOrderStoragePolicySnapshot()` 在正常购物车结账（[`commerce-checkout.ts`](../../../packages/core/commerce-checkout.ts) `executeCartPayment` & `executeRenewCartOrderQuote`）与结构化人工报价建单（[`manual-quote-claims.ts`](../../../packages/core/manual-quote-claims.ts) `executeAcceptManualQuote`）时即时锁定当前已批准发布的 `policy_version_id`、`policy_version`、`free_days`、`timezone` 与 `rate_schedule`，不受后续全局费率或缩短天数影响。
  - `startPostReportStorageClockForRelease()` 仅面向经本次正式 QA 发布批次/任务检验且非确认样、非 `uninspected_custody_only` 实物启动 `post_report_free` 时钟；若此前存在任何未停止的 `customer_waiting`（含 `waiting_free`、`overdue_accruing`、`paused_platform`、`paused_manual_quote`）时钟，先关闭旧计费段并原子切换，避免重复计费或 `23505` 冲突；修订/补语种/重试绝不重置已开启免费期。
  - `startCustomerWaitingClock()`、`transitionStorageClockState()`、`changeStorageBillingSegment()` 与 `listStaffStorageClocks()` 强制校验未知归属阻断（`422 STORAGE_UNKNOWN_OWNER_BILLING_FORBIDDEN`）、确认样排除、订单归属、实测体积必填（`422 STORAGE_VOLUME_MEASUREMENT_REQUIRED`）、`special_manual_quote` 自动记录 `paused_started_at` 并在复工后顺延平台责任时间、仓库范围隔离（`requiresWarehouseScope: true` / `assertWarehouseAccess`）与强制 MFA。
  - `runStorageAccrualAndReminderCycle()` 接入 [`worker.ts`](../../../packages/core/worker.ts) `trackingTick()` 与 `storage.clock_notice` 外发队列，按唯一幂等键 `UNIQUE (clock_id, accrual_period_key, entry_kind)` 支持多日漏跑补偿；`paused_platform` 与 `paused_manual_quote` 抑制计费与逾期催告；满 60 天仅置 `disposal_review_flagged_at` 供人工复核，严禁自动扣卡或自动处分实物；生产环境下 `POST /staff/storage/run-accrual-cycle` 禁止自定义未来 `as_of`（`403`）。
- **门户与公开页面**：[`app/public-storage-policy.tsx`](../../../app/public-storage-policy.tsx)、[`app/storage/page.tsx`](../../../app/storage/page.tsx)、[`app/zh/storage/page.tsx`](../../../app/zh/storage/page.tsx)、[`app/admin-storage-policy.tsx`](../../../app/admin-storage-policy.tsx)、[`app/customer.tsx`](../../../app/customer.tsx)（`OrderOrdinaryStoragePanel`）。
- **RBAC / 路由 / 双语文案**：[`authz-contract.ts`](../../../packages/core/authz-contract.ts)、[`portal-routes.ts`](../../../packages/core/portal-routes.ts)（保持 `adminTabs` 精确契约）、[`i18n/messages.ts`](../../../packages/core/i18n/messages.ts)（新增 8 个双语错误码，总计 366 固定键）。

## 3. 全量门禁与独立只读审计证据

- **集成测试套件**：[`tests/pkg9-wave57-ordinary-storage-clocks.test.mts`](../../../tests/pkg9-wave57-ordinary-storage-clocks.test.mts)（`T57-1`–`T57-5` `5/5 PASS`）。
- **隔离宿主机全量门禁（最后一次修改后实测）**：
  - `GATE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_gate_w57" TEST_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" DATABASE_URL="" bash scripts/gate.sh all` -> **PASS**
  - `python-contracts`：264 任务、`16/16` 契约回归检查 OK
  - `node-checks`：`tsc --noEmit` 0 错、`check:i18n` `366` 固定键（中英齐全、`16` SEO 路由配对）
  - `database`：空库 `001–065` + `verify.sql` + 不可变触发器 PASS
  - `build`：`QCW_DEMO=0 npx next build` PASS
  - `integration`：**378/378 PASS**（0 fail / 0 skipped）
- **两轮独立只读审计**：
  - Round-1（`ee7bcd2f-9f8c-49b1-b9a0-2f86d822d61f`）：指出 `0 P0 / 6 P1 / 6 P2`，全部已在根因层修复并加入 `T57-5` 回归验证。
  - Round-2（`6eaebd11-2d4f-4d3f-839b-1277e1d5ec4c`）：核对全部 12 项整改及历史受保护边界后正式签发 **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。
