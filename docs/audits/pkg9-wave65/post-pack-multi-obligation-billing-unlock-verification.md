# PKG-9 Wave 65（`TASK-229B` · E558–E562 · 真实打包后多义务账单与付款解锁）交付与验收报告

- **任务编号**：`TASK-229B`（`PKG-9` · `E558–E562` · `BILL-01/02` / `FRT-03` / `SHP-01` / `§62/63/91` 真实打包后多义务账单与付款解锁）
- **回退基线**：`5be4d27`（`TASK-228B` 已合入 `main`）
- **数据库迁移**：零新增 SQL 迁移（复用已锁定的 `001`–`070`；历史迁移与 `docs/contracts/*`、`adminTabs`/`warehouseTabs`、`L04` `PRODUCTION_NOT_READY` 均零改动）

---

## 一、核心交付摘要

1. **真实打包出库放行资格核验与账务双向解锁/重锁联动（`packages/core/outbound-packing.ts`、`packages/core/http.ts`）**
   - 新增 `evaluateOutboundJobReleaseEligibility(db, jobId, opts)`、`syncOutboundDispatchBatchReleaseFromObligations`、`syncOutboundDispatchBatchReleaseFromItems`（共享 `syncOutboundDispatchJobsList` 统一获取 `org:${orgId}` 咨询锁防 AB-BA 死锁）、只读核验 `getOutboundJobReleaseEligibility` 与隔离提交式交接前守卫 `assertOutboundJobReadyForHandoverIsolated`（先提交 `'paid' -> 'quoted'` 重锁与 `outbound_dispatch_relocked` 审计再抛 `409`，防止错误回滚丢失锁定与审计记录）。
   - 全量校验以下条件：必须存在 sealed cartons 与有效正式报价且仍有未交接实物（禁止零余件虚假放行、禁止无 verified $0 预付面单时清空应付放行 `MISSING_DISPATCH_OBLIGATIONS`）；`active_receivable_ids` 与同批次/待交接实物名下全部活跃应收（含新增超期仓储、确认样续费、增项费用）均须实付或合法 MFA 豁免；存在未结账单周期/增项（`UNPAID_NEW_OBLIGATIONS_BLOCK_DISPATCH`）、尚未入账的正向 `storage_fee_accruals`（`OVERDUE_STORAGE_UNPAID_BLOCKS_DISPATCH`）、在审/已成退款（`REFUNDED_OBLIGATION_BLOCKS_DISPATCH`）、未胜诉或直接 `'lost'` 支付争议（`DISPUTED_OBLIGATION_BLOCKS_DISPATCH`）、活跃 `order_blocks`/`on_hold` 或盘点/事件/隔离冻结（`itemQuarantineSql` + `itemHandlingHoldSql` → `ITEM_FROZEN_OR_BLOCKED`）时立即阻断交接并将 `dispatch_batches` 重锁回 `'quoted'`。
   - 强化 `reopenPackForRepackOrAddressChange`：先锁 `org:${orgId}`；全批实物已交接（0 件剩余）时拒绝重开（`409 INVALID_STATE`）；重包/改址将旧 `open`/`expired` 应收安全置为 `superseded`，作废旧合并账单与免登录付款链接并保留全额退款历史账态。
   - 开放员工只读与交接前核验接口：`GET /staff/(?:packing/jobs|outbound/pick-pack-jobs)/:id/release-eligibility` 与 `POST /staff/(?:packing/jobs|outbound/pick-pack-jobs)/:id/verify-release`。

2. **统一应收结算、免登录链接校验、重包滞后账单拦截与部分交接/跨单争议退款联动（`packages/core/unified-receivables.ts`、`packages/core/ordinary-storage.ts`、`packages/core/i18n/messages.ts`）**
   - `initiateSecondaryStatementCheckout` 强制核验合并账单内有效明细均为 `open` 且 `voided_at IS NULL`，并精确锁定 pack-quote 义务（`quote_version_id IS NOT NULL OR source_ref_type IN ('dispatch_pack_freight', 'dispatch_pack_material_handling')`）拦截重包后失效旧报价（`409 STALE_PACK_QUOTE_SUPERSEDED`），同时放行同批次非报价增项应收正常结账。
   - 新增 `resolveObligationCustodyAndOrders` 穿透 `dispatch_batch_id` → `dispatch_batch_items` → `warehouse_items` → `order_line_item_links` → `order_lines`，在部分交接场景下为退款与拒付精确标记 `physical_custody_already_handed_over = true` 与 `requires_manual_risk_review = true`，并将 `payment_dispute` `order_blocks` 覆盖合箱批次关联的全部跨订单单号。
   - 在 `createReceivableObligation`、`grantReceivableFreeAuthorization`、`settleSecondaryBillingIntent`、`approveOrRejectSecondaryBillingRefund`、`applySecondaryRefundOutcome`、`openOrUpdateSecondaryBillingDispute`、`resolveSecondaryBillingDispute` 与 `runStorageAccrualAndReminderCycle` 全链路同步 `dispatch_batches` 解锁/重锁状态，并修齐全局 `org:${orgId}` 锁序。
   - `i18n/messages.ts` 新增 6 个双语错误键（全库 `412` 固定键）。

3. **Wave 65 端到端集成测试（`tests/pkg9-wave65-post-pack-multi-obligation-billing-unlock.test.mts`）**
   - `T65-1`–`T65-5` 覆盖：跨单合箱打包（正式运费+耗材操作费+超期仓储+确认样续费+增项服务）单账单原商户 Stripe Webhook 精准分摊与自动解锁；签名链接 GET 只读防误扣、重包改址作废旧账单/旧链接并使迟到回调与并发双付安全进对账工单（且不误伤同批次非报价增项结账）；超期仓储/隔离冻结自动重锁并落盘 409 后审计、`grantReceivableFreeAuthorization` 合法 MFA 豁免解锁；两箱跨单合箱部分交接一箱后发生争议/直接 `'lost'` 拒付/原商户部分退款（含风控人工复核标志、全部跨单阻塞、待执行退款重锁、0 余件禁重包）及跨仓/跨租户/禁假零放行/双语错误码校验。

---

## 二、两轮独立只读审查与根因整改

由独立只读子代理 `2037c993-82a8-4727-be20-bf70be73afcf` 执行代码与测试逐行审计：

- **Round-1 发现（`0 P0 / 1 P1 / 4 P2` → 全部根因整改并回归锁死）**：
  1. `[P1]` `initiateSecondaryStatementCheckout` 的 `stalePackOb` 未区分正式打包报价与非报价 `dispatch_batch_id` 增项应收；已限定仅校验 `quote_version_id IS NOT NULL` 或打包运费/操作费来源，并在 `T65-2` 补齐同批次非报价增项正常结账与解锁回归。
  2. `[P2]` `assertOutboundJobReadyForHandover` 原在 `extraWrite` 事务内抛 `409` 导致重锁写库与审计被回滚，且 `runStorageAccrualAndReminderCycle` 未同步重锁；已改为提交式 `assertOutboundJobReadyForHandoverIsolated` 与计提周期 `syncOutboundDispatchBatchReleaseFromItems` 联动，并在 `T65-3` 验证 409 响应后重锁与审计持久化。
  3. `[P2]` `evaluateOutboundJobReleaseEligibility` 补齐 `itemQuarantineSql` + `itemHandlingHoldSql`（盘点/事件/隔离冻结）阻断，并在 `T65-3` 验证。
  4. `[P2]` 统一 `createReceivableObligation`、`grantReceivableFreeAuthorization`、`resolveSecondaryBillingDispute`、`issueActualPackFormalQuote`、`reopenPackForRepackOrAddressChange`、`syncOutboundDispatchJobsList` 与 `verifyAndSyncOutboundJobReleaseInTx` 的全局 `org:${orgId}` 锁序，消除 AB-BA 死锁窗口。
  5. `[P2]` 修复直接以 `'lost'` 状态到达的拒付事件在 `openOrUpdateSecondaryBillingDispute` 与 `evaluateOutboundJobReleaseEligibility` 被当作 closed 放行的问题，并在 `T65-4` 实证直接 `'lost'` 拒付阻断 `409 DISPUTED_OBLIGATION_BLOCKS_DISPATCH`。
- **Round-2 复审签发**：**`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**，确认全部保护边界零改动。

---

## 三、全量 5 阶段统一门禁实测证据

| 门禁阶段 | 执行命令 | 实测结果 |
|---|---|---|
| `python-contracts` | `bash scripts/gate.sh python-contracts` | **PASS**：264 任务 / E1–E654 / 121 页面 / 147 用例 / 82 AT / 67 门禁 / 51 操作；16 项负向回归 16/16 OK |
| `node-checks` | `bash scripts/gate.sh node-checks` | **PASS**：`tsc --noEmit` 0 错；`check-i18n` **412 固定键**全过（`en-US`/`zh-CN` 完整、0 占位符错配、16 SEO 路由配对） |
| `database` | `GATE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_gate_w65" bash scripts/gate.sh database` | **PASS**：空库完整应用 `001`–`070` + `docs/contracts/verify.sql` + 全量 `55000` 触发器验证通过（随后已 `dropdb` 清理） |
| `build` | `bash scripts/gate.sh build` | **PASS**：`QCW_DEMO=0 npx next build`（Next.js 16.4.5 Turbopack）构建通过（随后已清理 `.next`） |
| `integration` | `GATE_TEST_ADMIN_URL="postgres://jianouyang@127.0.0.1:5432/postgres" bash scripts/gate.sh integration` | **PASS**：隔离临时库 `qcw_test-gate-1796551888-92978` 全量 **418/418 PASS**（0 fail / 0 skipped / `214748.274459ms`），含 `T65-1`–`T65-5` `5/5 PASS` |
