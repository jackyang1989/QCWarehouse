# PKG-9 Wave 64（`TASK-228B` · E553–E557 · Golden Sample Matching 独立经营闭环）交付与验收报告

- **任务编号**：`TASK-228B`（`PKG-9` · `E553–E557` · `32-H` / `RUX04` / `W06` / `STG-04` / `T109` / `§08/64/91` 确认样匹配独立经营闭环）
- **回退基线**：`812599e`（`TASK-228` 已合入 `main`）
- **数据库迁移**：零新增 SQL 迁移（复用已合入并锁定的 `001`–`070`；历史迁移与 `docs/contracts/*`、`adminTabs`/`warehouseTabs`、`L04` `PRODUCTION_NOT_READY` 均零改动）

---

## 一、核心交付摘要

1. **抽样计划编译门禁与双层并发锁（`packages/core/sampling-compiler.ts`）**
   - 在 `compileSamplingPlanBatch`（`service_type === 'reference_match'`）将规范确认样基准（`golden_sample_benchmarks`）置于第一锁序并优先执行 `assertBenchmarkCallableForMatching`，确保 `BENCHMARK_NOT_ACTIVE` / `BENCHMARK_FROZEN_BY_CORRECTION` / `BENCHMARK_FROZEN` / `BENCHMARK_EXPIRED` / `CUSTODY_PAYMENT_REQUIRED` / `FORBIDDEN` / `BENCHMARK_CATEGORY_MISMATCH` 语义不被底层泛化 `REFERENCE_UNAVAILABLE` 掩盖。
   - 显式检查 `active_callout_task_id` 与活跃未释放 `reference_reservations`（`released_at IS NULL FOR UPDATE`），以 `409 BENCHMARK_IN_USE` 拦截跨订单并发占用，并在关联 `commerce_service_groups.locked_benchmark_version` 校验基准修订一致性（`409 BENCHMARK_VERSION_CHANGED`）。

2. **活跃匹配占用期退役/取回/替换阻断与出事务冲突审计（`packages/core/golden-custody.ts`）**
   - 提取 `assertNoActiveReferenceReservation` 统一守卫 `replaceGoldenBenchmark`、`retireGoldenBenchmark` 与 `requestGoldenBenchmarkRetrieval`：同时检查 `active_callout_task_id` 与未释放 `reference_reservations`，阻断返回 `409 BENCHMARK_IN_USE` 并通过独立连接池 `pool` 将 `golden_outbound_conflict` 审计事件持久化落盘至 `audit_events`（不受 `409` 事务回滚丢失影响）。

3. **确认样匹配事实冻结、组件代码解析、防候选劫持与调用隔离（`packages/core/report-facts.ts`、`packages/core/report-renderer.ts`、`packages/core/report-qa-publish.ts`、`packages/core/i18n/messages.ts`）**
   - 在 `freezeReportFacts`（`report_kind === 'golden_sample_matching'`）移除宽松 `OR order_id = $3`、强制 `state NOT IN ('candidate', 'qa_approved') AND qa_approved_by IS NOT NULL AND sealed_at IS NOT NULL` 且按 `task_id` / `active_callout_task_id` / `golden_sample_callout_events.task_id` / `inspection_groups.reference_id` 精确绑定，零有效基准返回 `409 GOLDEN_BENCHMARK_REQUIRED`；同步新增可发布守卫 `assertGoldenMatchingPublishable`，挂载于 `reviewReportVariantQa(approve)`、`publishReportVariant` 与 `publishBusinessReportReleaseIsolated` 阶段一/阶段三校验。
   - 精确限定 `golden_sample_callout_events` 为 `WHERE benchmark_id = ANY($1::uuid[]) AND (task_id = ANY($2::uuid[]) OR task_id IS NULL)`，防止多单复用同一基准时调用记录跨单泄露。
   - 通过 `order_line_item_links JOIN warehouse_items` 将生产 `recordResults` 写入组任务的真实 `warehouse_items.id` UUID（以及单件 `'main'`/`'measurement'`）统一解析为规范 `warehouse_items.code`，计算排序后的 `benchmark_deltas` 与 `locked_benchmarks`。
   - `report-renderer.ts`（`CanonicalRenderDocument`、`buildCanonicalRenderDocument`、`renderReportHtml`、`renderReportPdf`）同源渲染 `benchmark_deltas` 至 `en-US` / `zh-CN` 在线 HTML 与 A4 PDF；`report-qa-publish.ts` 在发布提交后释放 `reference_reservations`、为全部受检来货样启用 15 日普通仓储计时并将 `expired` 确认样纳入排除列表，保证确认样保留独立有偿托管合同且不触发普通仓储计时。
   - `i18n/messages.ts` 新增双语错误码 `error.GOLDEN_BENCHMARK_REQUIRED`（全库 `406` 固定键）。

4. **严重报告纠错跨下游匹配订单与报告追溯（`packages/core/report-corrections.ts`）**
   - 扩展 `freezeLinkedBenchmarksForCase` 下游引用追踪：聚合 `golden_sample_callout_events`、`inspection_groups (purpose = 'reference_match')` 与 `commerce_service_groups (converted_order_id IS NOT NULL)` 关联订单（排除源 `orderId`）与关联报告，完整写入 `report_correction_benchmark_impacts.referencing_order_ids` / `referencing_report_ids` 并联动冻结受影响基准。

5. **Wave 64 端到端集成测试（`tests/pkg9-wave64-golden-sample-matching-loop.test.mts`）**
   - `T64-1`–`T64-5` 覆盖 `32-H`/`W06`/`Z16` 5 件确认样匹配全闭环（`5×$5 + $10 + 5×$8 = 7500` cents、版本锁定、并发锁、启封/UUID 组件实测/复封、10 项基线偏差计算、`en-US`/`zh-CN` HTML+PDF 文本解析、SoD QA 原子发布、预留释放、来货 15 日计时与确认样独立合同隔离）、不可调用态/版本漂移/并发占用、`409 BENCHMARK_IN_USE` 与 3 条出事务冲突审计及替换后 v1 PDF SHA-256 不可变性、严重报告纠错跨下游单号与报告追溯、零基准/未批候选拦截与跨租户/跨仓隔离。

---

## 二、两轮独立只读审查与根因整改

由独立只读子代理 `70dcc3cb-bc12-4846-8d4d-2e9cf8e55cce` 执行代码与测试逐行审计：

- **Round-1 发现（`0 P0 / 2 P1 / 2 P2` → 全部根因修复）**：
  1. `[P1]` `report-facts.ts` `benchmark_deltas[].item_code` 原先直接输出 `r.component`，在生产组任务写入 `warehouse_items.id` UUID 或单件 `'main'`/`'measurement'` 时会漏泄原始 UUID/标识；已改由 `order_line_item_links JOIN warehouse_items` 解析真实 `item_code`，并在 `T64-1` 改用 `recv5.itemIds[i]`（真实 UUID）实测 HTML/PDF 输出。
  2. `[P1]` `report-facts.ts` 原 SQL 包含 `OR order_id = $3` 且未排除 `'candidate'`/`'qa_approved'` 状态，导致未批候选可绕过 `GOLDEN_BENCHMARK_REQUIRED` 或跨行泄露；已移除 `OR order_id = $3` 并双重强制 `qa_approved_by IS NOT NULL AND sealed_at IS NOT NULL AND state NOT IN ('candidate', 'qa_approved')`，并在 `T64-5` 回归验证。
  3. `[P2]` `report-facts.ts` 移除 `allCalloutEvents` 兜底回退并直接以 `AND (task_id = ANY($2::uuid[]) OR task_id IS NULL)` 隔离多单调用历史，在 `T64-5` 实证 Order 1 与 Order 2 零泄露。
  4. `[P2]` 在 `T64-2` 步骤 1 补齐针对未付款 `sealed` 基准调用 `POST /me/commerce/carts/:id/service-groups` 的实测断言（`409 BENCHMARK_NOT_ACTIVE`）。
- **Round-2 复审签发**：**`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**，确认全部保护边界零改动。

---

## 三、全量 5 阶段统一门禁实测证据

| 门禁阶段 | 执行命令 | 实测结果 |
|---|---|---|
| `python-contracts` | `bash scripts/gate.sh python-contracts` | **PASS**：264 任务 / E1–E654 / 121 页面 / 147 用例 / 82 AT / 67 门禁 / 51 操作；16 项负向回归 16/16 OK |
| `node-checks` | `bash scripts/gate.sh node-checks` | **PASS**：`tsc --noEmit` 0 错；`check-i18n` **406 固定键**全过（`en-US`/`zh-CN` 完整、0 占位符错配、16 SEO 路由配对） |
| `database` | `GATE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_gate_w64" bash scripts/gate.sh database` | **PASS**：空库完整应用 `001`–`070` + `docs/contracts/verify.sql` + 全量 `55000` 触发器验证通过（随后已 `dropdb` 清理） |
| `build` | `bash scripts/gate.sh build` | **PASS**：`QCW_DEMO=0 npx next build`（Next.js 16.4.5 Turbopack）构建通过（随后已清理 `.next`） |
| `integration` | `GATE_TEST_ADMIN_URL="postgres://jianouyang@127.0.0.1:5432/postgres" bash scripts/gate.sh integration` | **PASS**：隔离临时库 `qcw_test-gate-1796550472-85401` 全量 **413/413 PASS**（0 fail / 0 skipped / `217613.7915ms`），含 `T64-1`–`T64-5` `5/5 PASS` |
