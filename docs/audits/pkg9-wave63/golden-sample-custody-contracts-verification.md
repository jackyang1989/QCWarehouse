# PKG-9 Wave 63（`TASK-228` · E547–E552 · 确认样独立合同、续存及退役）交付与验收报告

- **任务编号**：`TASK-228`（`PKG-9` · `E547–E552` · `STG-04` 确认样独立合同、续存及退役）
- **回退基线**：`94e3a5a`（`TASK-216B` 已合入 `main`）
- **数据库迁移**：增量新增 [070_golden_sample_custody_contracts_and_lifecycle.sql](../../../packages/db/migrations/070_golden_sample_custody_contracts_and_lifecycle.sql)（历史迁移 `001`–`069` 与 `docs/contracts/*` 零改动）：
  - `golden_sample_storage_policies`（含 DB 级 `auto_renew_allowed = false`、`published_by <> created_by` SoD、已发布/替代态 `55000` 不可变触发器与默认 `GOLDEN-DEFAULT-v1` §08/§64.5 种子配置）
  - `golden_sample_custody_contracts`（含 `auto_renew = false` 约束、单一待付合同部分唯一索引、`active` 必须具备实付及有效窗口校验、`55000` 商业条款与已结时间窗不可变触发器）
  - `golden_sample_lifecycle_events`（只追加写 `55000` 触发器）与 `golden_sample_reminder_deliveries`（到期前后分级去重）
  - `golden_sample_benchmarks` 增量扩展版本替换链、条件状态、调用计数与退役/取回时间字段

---

## 一、Pre-070 隔离备份恢复演练

执行命令：`SOURCE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" npm run ops:backup-verify`

- `migrations_verified = 69`
- `dump_sha256 = 4926c106ac131b739e3005eaabb8d5038bd3ba3c95d6abac045fae9e9855e8ae`
- `manifest_sha256 = 63ae576e688bd6662820e45623c32b21bdd343e4cdf97f1b7273a4be95922eb1`
- `corrupt_backup_rejected = true`
- `rpo_seconds = 1`, `rto_ms = 3340`, `all_assertions_passed = true` → **PASS**

---

## 二、核心交付摘要

1. **确认样独立合同、显式周期与无自动续费（`packages/core/golden-custody.ts`, `packages/core/unified-receivables.ts`）**
   - 严守“铅封入库 ≠ 激活可调用”：独立 QA 与专柜铅封后停留在 `sealed`，实时同步 `reference_samples` 为 `pending_safe_storage`，绝不提前进入 `/me/commerce/golden-samples` 可调用列表或支持调用。
   - 客户或授权员工选择 30 / 90 / 180 / 365 天独立周期及 `standard` / `large` 规格，永久拒绝 `auto_renew = true`（`422 AUTO_RENEW_FORBIDDEN`）；365 天读取独立配置周期价（`$60` / `$120`）而非 30 天简单乘 12；支持按订单预付槽位计数核销建档费避免重复收费（同单超出已购槽位的第 2 份基准仍正常计收建档费），切换未付周期时安全作废旧应收/旧账单（拦截处理中/已付/争议账单 `409 CONTRACT_PAYMENT_IN_PROGRESS`）。
   - 接入 `unified-receivables.ts`（`issueGoldenCustodyReceivableObligation` + `createSecondaryBillingStatement` + `settleSecondaryBillingIntent` 事务内结算钩子与 `grantReceivableFreeAuthorization`），仅经服务端实付核验后激活合同与基准、续存周期从原到期时间顺延、同步 `reference_samples` 为 `active` 并自动终止同实物普通 15 日仓储计时（确保互不重叠）。

2. **到期自动停用、分级提醒、异常冻结/纠偏联动、替换/退役/取回与持续义务（`packages/core/golden-custody.ts`, `worker.ts`, `communications.ts`, `reads.ts`, `operations.ts`, `outbound-packing.ts`, `ordinary-storage.ts`, `report-corrections.ts`, `compare-golden-desk.ts`）**
   - `runGoldenCustodyExpiryAndReminderSweep` 与 `worker.ts`（`trackingTick`）定期将逾期基准切换为 `expired`、阻断新匹配与调用、保留实体专柜保管不自动续费亦不自动销毁；投递前二次校验 `golden_sample_reminder_deliveries.status = 'queued'`，对已续存/退役取消的提醒自动跳过不误发。
   - 支持异常状态冻结（`aging`/`damaged`/`contaminated`/`under_review`）与经独立复核 + 15 分钟 MFA + SoD 解冻；接入二次支付争议（`openOrUpdateSecondaryBillingDispute` -> `freezeGoldenBenchmarksForBillingDispute` 自动冻结受争议确认样基准并阻断解冻直至争议结案）；保护 `report_correction:*` 纠偏冻结不被绕过。
   - 支持替换版本递增（创建 `v+1` 候选并保持历史 `archived_measurement_spec_hash` / `measurement_snapshot` 不可变）、主动退役与实物取回（有在途 `active_callout_task_id` 时拦截 `409 BENCHMARK_IN_USE`，解锁后可正常进入 Wave 61 合箱出库）；原订单 `closed` 不影响持续保管义务，且在 `exportCustomerPrivacyData` / `requestCustomerPrivacyAction` 中显式纳入 `active_golden_benchmarks` 阻止直接注销账户。

3. **RBAC、路由、i18n 与前端入口 `PAGE-C28`（`authz-contract.ts`, `http.ts`, `portal-routes.ts`, `messages.ts`, `app/customer-golden-samples.tsx`, `app/portal.tsx`）**
   - 新增 `golden.policy_manage`、`golden.contract_manage`、`golden.lifecycle_manage`、`golden.lifecycle_unfreeze`；开放 `/me/golden-samples*`、`/me/reference-samples` 及 `/staff/golden-samples/*` 端点；新增 `customerTabs` 入口 `/golden-samples`（`PAGE-C28`，`adminTabs`/`warehouseTabs` 零改动）与 5 个双语错误码（全库 `405` 固定键）。

---

## 三、独立只读审查与根因整改

- 注：本包调用 read-only `research` 子代理 `c768401e-a896-43c4-83f3-428c1d5f138d` 时因上游模型配额受限（`RESOURCE_EXHAUSTED 429`）未能返回；随后由独立评审流程按完整只读差异逐行复核，检出 `0 P0 / 3 P1 / 2 P2` 并已全部根因整改与回归验证：
  - `P1-1`：`worker.ts` 投递 `golden.custody_reminder` 前需校验并推进 `golden_sample_reminder_deliveries.status`（`queued -> sent`），防止已续存/退役取消的提醒仍被出箱误发；同步在 `communications.ts` 与 `reads.ts` 分类/SQL 过滤中完整映射 5 类 `golden.custody_*` 与 `billing.%`。
  - `P1-2`：`unfreezeGoldenBenchmark` 禁止直接解冻未结案 `billing_dispute:*` 基准，并按真实 `pending_payment` 合同行判定恢复为 `contract_pending_payment` 或 `sealed`。
  - `P1-3`：`openOrUpdateSecondaryBillingDispute` 自动调用 `freezeGoldenBenchmarksForBillingDispute`（使用安全锁查无 `DISTINCT + FOR UPDATE` 冲突）冻结涉争议确认样基准并同步 `reference_samples`。
  - `P2-1`：`detectArchivalFeeAlreadyPaid` 按同订单已占用 `archive_new_golden_samples` 槽位数核算，防止同单第 2 份基准搭便车免缴建档费。
  - `P2-2`：`freezeGoldenBenchmark` 使用实落库 `golden_sample_callout_events.id` 生成确定性 `dedupe_key`。
- 并在 [tests/pkg9-wave63-golden-sample-custody-contracts.test.mts](../../../tests/pkg9-wave63-golden-sample-custody-contracts.test.mts) 补齐 `T63-1`–`T63-5` 与上述 5 项回归断言，跨波次套件（Wave 46 / 58 / 61 / 63 + `workflow.test.mts`）一次全过。

---

## 四、全量 5 阶段统一门禁实测证据

| 门禁阶段 | 执行命令 | 实测结果 |
|---|---|---|
| `python-contracts` | `bash scripts/gate.sh python-contracts` | **PASS**：264 任务 / E1–E654 / 121 页面 / 147 用例 / 82 AT / 67 门禁 / 51 操作，16 项负向回归 16/16 OK |
| `node-checks` | `bash scripts/gate.sh node-checks` | **PASS**：`tsc --noEmit` 0 错；`check-i18n` **405 固定键**全过（0 占位符错配，16 SEO 路由配对） |
| `database` | `GATE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_gate_w63" bash scripts/gate.sh database` | **PASS**：空库完整应用 `001`–`070` + `docs/contracts/verify.sql` + 全量 `55000` 触发器验证通过（随后已清理临时库） |
| `build` | `bash scripts/gate.sh build` | **PASS**：`QCW_DEMO=0 npx next build` Next.js 16.4.5 编译与 10/10 静态页生成成功 |
| `integration` | `GATE_TEST_ADMIN_URL="postgres://jianouyang@127.0.0.1:5432/postgres" bash scripts/gate.sh integration` | **PASS**：**408/408 PASS**（0 fail, 0 skipped, 238884ms，含 `T63-1`–`T63-5` `5/5`） |
