# PKG-9 Wave 58 (`TASK-229` · `E533–E538`) — 统一应收、二次账单引擎与原商户退款对账交付验收报告

- **任务编号**：`TASK-229` (`PKG-9 · E533–E538`)
- **权威依据**：`docs/QC_Warehouse_生产级统一重构执行指令_最终完整01-116_AI服务与专业翻译全业务闭环版.md`（§63 `63.1–63.5`）、`docs/开发规格.md`（§10.6 / 附录 C / `PAGE-C22` / `PAGE-M06` / `PAGE-M07`）、`packages/core/receivables-contract.ts`
- **基线回退提交**：`4bb8c4e`（`TASK-227` · `PKG-9 Wave 57`）

## 1. Pre-066 隔离备份恢复演练与增量迁移

- **Pre-066 隔离备份恢复演练**（`SOURCE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" npm run ops:backup-verify`）：
  - `migrations_verified=65`
  - `dump_sha256=4acc353b97908855c5f41f1428a8113f37123fa4084e7303868845e6642fe516`
  - `rpo_seconds=1` · `rto_ms=2909` · `corrupt_backup_rejected=true`
- **增量迁移**：`packages/db/migrations/066_unified_receivables_secondary_billing_and_reconciliation.sql`（历史 `001`–`065` 与 `docs/contracts/*` 零改动）：
  - 新建 11 张表：`receivable_obligations`、`receivable_obligation_sources`、`billing_statements`、`billing_statement_items`、`billing_payment_intents`、`billing_payment_allocations`、`billing_refunds`、`billing_refund_allocations`、`billing_disputes`、`finance_cost_ledger_entries`、`finance_manual_adjustments`。
  - 配齐 `SQLSTATE '55000'` 不可变/禁止删除与防历史字段/商户实例篡改触发器、唯一部分索引及 PayPal 手动双人复核（SoD）表级约束。

## 2. 核心实现摘要

1. **统一独立应收与仓储欠费实体化（`packages/core/unified-receivables.ts`）**：
   - 支持首次检测补充、国内代寄/包材操作、超期仓储、确认样建档/续存及客户主动复检费用独立建账；严格阻断平台返工收费（`REWORK_CHARGE_FORBIDDEN`）及未批准价格/零价伪造。
   - 对接 Wave 57 `storage_fee_accruals` / `storage_custody_clocks` 自动物化应收义务并反写唯一 `billing_obligation_id`。
   - 合法免费授权豁免仅在 `finance` + MFA 下生效，自动作废挂靠的开放合并账单、停用 `billing_statement_items` 并取消未付意图。
2. **可合并二次账单与防并发双付（`packages/core/unified-receivables.ts` + `packages/core/payments.ts`）**：
   - 同客户组织、同币种、同绑定收款商户实例、状态兼容且报价未过期的多个应收义务可按客户授权合并生成 `billing_statements`（账单过期时间受最短有效报价上限约束）。
   - Checkout 使用行锁 + `bsi.is_active` + `quote_expires_at` 校验并复用在途意图（防双击/渠道切换双付），且当 PayPal 手动凭证已登记待核验时阻止直接作废切换渠道（`MANUAL_RECEIPT_PENDING`）。
   - 严禁前端回跳解锁；仅凭原商户 Stripe Webhook 验签、金额/币种/商户匹配核验确认后，按精确分配落账至 `billing_payment_allocations` 并更新出库放行守卫；逾期/被替代账单迟到款自动开立 `PAY-` 财务人工对账工单。
3. **原商户退款、争议冻结与多币种对账（`packages/core/unified-receivables.ts` + `packages/core/worker.ts` + `packages/core/http.ts`）**：
   - 切换主收款商户实例后，历史已付意图仍严格路由回原 `merchant_instance_id` 执行退款（拒跨商户路由并支持凭证退役降级至 `manual_followup_required`），拒绝超额退款，已出库/移交实物（`outbound`/`disposed` 等）自动标 `requires_manual_risk_review` 且绝不伪造库存回滚。
   - PayPal 手动凭证严格分离登记（`finance.manual_receipt_record`）与核验（`finance.manual_receipt_verify` + MFA + SoD），禁止核验人覆写实收金额。
   - 拒付/争议实时冻结关联订单及义务；`resolve` 禁止客户端覆写通道状态，仅在服务端确认通道已结案（如 `charge.dispute.closed`）且非 `lost` 时放行并准确恢复 `refunded`/`partially_refunded`/`paid`。
   - 新增运费/包材实际成本录入与批量导入、MFA 手工调账及按商户 × 币种隔离对账报表（区分 `USD`/`CNY` 应收账龄）。
4. **权限、多语种错误码与三端 UI（`packages/core/authz-contract.ts`、`packages/core/i18n/messages.ts`、`app/customer-billing-obligations.tsx`、`app/customer.tsx`、`app/admin-receivables-billing.tsx`、`app/admin-finance.tsx`）**：
   - 新增 RBAC 动作 `billing.obligations_manage`、`billing.waiver_approve`、`billing.reconcile_adjust`；保持 `staffTabs` 精确契约；新增 9 个双语错误码（全库 `375` 固定键、`16` SEO 路由对零破坏）。
   - 交付 `PAGE-C22` 客户统一账单/合并结账视图及 `PAGE-M06`/`PAGE-M07` 后台应收、豁免、原商户退款、争议、成本导入与多币种对账面板。

## 3. 两轮独立只读审计与全量门禁结果

- **Round-1 独立只读审查**（`08c61e28-6c24-4e01-a1b8-a24ae5de2678`）：报告 `1 P0 / 3 P1 / 4 P2`，已全部完成根因修复并新增对应回归断言：
  - **P0 #1**：修复 Checkout `success_url`/`cancel_url` 使用 `appOrigin()` 绝对 URL，并在创建会话前执行 `stripeSettingsFromDb(db)` 全局渠道开关与 Live 模式守卫。
  - **P1 #2**：退款与争议的交接风险校验统一对齐真实库态 `outbound`/`disposed` 等，绝不漏判或伪造库存回滚。
  - **P1 #3**：`resolveDisputeSchema` 移除客户端状态覆写，强制要求服务端闭环状态及恢复 `partially_refunded`/`refunded` 真实账态。
  - **P1 #4**：PayPal 手动收款拆分为登记与核验双权限，禁止核验人篡改金额并锁定待核验期间切渠道（`MANUAL_RECEIPT_PENDING`）。
  - **P2 #5–#8**：豁免自动作废开放父账单与停用明细、`billing_statements.expires_at` 受报价到期上限约束、Stripe `refunds.create` 严格校验与异步 `refund.*` 回调对账，以及分币种账龄/UI 币种格式化。
- **Round-2 独立只读复审**（`59121ffa-41f0-455a-bad3-2d1d410b5b32`）：签发 **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。
- **全量统一门禁 `scripts/gate.sh all`**（隔离库 `qcw_gate_w58` + `qcw_test`，退出码 `0`）：
  - `python-contracts`：`264` 任务、`67` 生产门禁、`16/16` 负向回归通过。
  - `node-checks`：`tsc --noEmit` 0 错误、`check:i18n` `375` 固定键（`en-US`/`zh-CN` 完整、16 SEO 对通过）。
  - `database`：空库 `001`–`066` 顺序迁移、`docs/contracts/verify.sql` 与全表 `55000` 不可变触发器校验通过。
  - `build`：`QCW_DEMO=0 npx next build` 成功。
  - `integration`：**383/383 PASS**（0 fail / 0 skip），包含 `tests/pkg9-wave58-unified-receivables-billing.test.mts`（`T58-1`–`T58-5` 全部通过）。

> **范围边界说明**：按 `K01` 台账约定，本包交付完整通用统一应收与二次账单引擎、仓储欠费消费及隔离环境变量模拟商户测试验证；真实打包/合箱/运费账单及确认样续存真实消费者将在 `TASK-224`/`228`/`229B` 中承接；`PRODUCTION_NOT_READY` 与所有 `L04` 门禁状态保持未签出。
