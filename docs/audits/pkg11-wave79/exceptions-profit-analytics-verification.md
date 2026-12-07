# PKG-11 Wave 79（TASK-239 · E626–E628 · 统一异常与真实经营分析）核验证据

- **任务编号**: `TASK-239`（`PKG-11 Wave 79 · E626–E628`）
- **基线提交**: `d4efa2af7737fb079eb2bdd179c2e069ad6232d3`（`d4efa2a`）
- **权威依据**: `01–116` §10 / §69 / §71 / §71.2 / §112、`PAGE-M01` / `M08` / `M19` / `M30`、`UX-A01` / `Z23` / `RUX10` / `R06` / `R10` / `T56`

## 1. Pre-084 隔离备份/还原预检
- 命令：`SOURCE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" node scripts/pre-migration-backup-restore.mjs`
- 结果：**PASS**
  - `git_sha`: `d4efa2af7737fb079eb2bdd179c2e069ad6232d3`
  - `migrations_verified`: `83`
  - `immutable_triggers_verified`: `5`
  - `dump_bytes`: `2269386`
  - `dump_sha256`: `2004903297578ca33f6288db9e4e64bc90f3ef24d0e26c81e2fda33251a73944`
  - `manifest_sha256`: `d5e91a331c493df030eeafb8fdf8d1e1bf0188f8d9e39bf3a63da65e1a9f6e4f`
  - `corrupt_backup_rejected`: `true`、`rpo_seconds`: `1`、`rto_ms`: `3468`、`all_assertions_passed`: `true`

## 2. 交付范围与根因保障
1. **增量只追加 SQL 迁移**：`packages/db/migrations/084_unified_exceptions_and_profit_analytics.sql`
   - `exception_center_assignments`：10 类业务异常源治理覆盖表（稳定 `dedup_key`、责任方、分派、升级与 SLA），不替代真实业务源状态。
   - `exception_center_events`：只追加不可变处置审计表（`55000` 触发器 `guard_exception_center_events_immutable`）。
   - `profit_preflight_rux10_runs`：`RUX10` 费率发布前试算不可变留痕表（`55000` 触发器与 `commercial_approval_owner = 'TASK-197B'`）。
2. **统一异常中心与真实经营利润引擎**：`packages/core/exception-profit-center.ts`
   - **十类真实业务源实时聚合（严格剔除客户商品缺陷）**：`receiving_exceptions`、`incident_cases`（安全格式化 `jsonb` `resolution`）、`inspection_task_exceptions`（含 `open` 与 `escalated`）、`media_reconciliation_anomalies`、`reconciliation_discrepancies`（对齐 076 四类活跃态与 `verified_resolved`/`superseded_exception`）、`monitoring_alerts`（`warning -> high` / `info -> low` 严重度映射）、`billing_disputes` / `payment_disputes`（完整排除六类已结案态）、`outbox_events`（死信与 `unknown_outcome`）与 `storage_custody_clocks`（非停止态且触发 60 天人工复核）。
   - **防伪关闭与治理安全**：`verify_source_closed` 实时回查业务源，仍活跃时拒收 **`409 EXCEPTION_SOURCE_STILL_ACTIVE`**；列表强制活跃源覆盖旧关闭标记；`reassign` 强检在职与安全状态 `staff_profiles`、目标角色域权限及 `resolveScopedWarehouses`（兼容自定义 RBAC 仓域）；按 `allowedReadDomainsForRoles` + `resolveScopedWarehouses` 隔离视图；畸形编码 `dedup_key` 返 `422 INVALID_REQUEST`。
   - **`R10` 对象存储物理字节去重核算**：按 `storage_objects` 唯一键分别统计原件/派生/PDF/导出/隔离/暂存物理字节，通过 `linked_physical_originals_bytes` 精确计算多报告共享原件的逻辑引用量与去重节省；无费率卡诚实标 `unknown`（绝不伪装 0）；非财务角色访问 `/staff/admin/storage-accounting` 严格脱敏 `cost_estimate`。
   - **§71.2 / `Z23` / `T56` 真实利润与订单级财务分析**：默认剔除 `orders.is_test = true`（覆盖主单、配额、发运、仓储、二次账单、AI `environment='production'`、通知及成本台账）；完整保留 `succeeded`/`partially_refunded`/`refunded` 毛收入与费用；`LEFT JOIN LATERAL` 结算表防行放大且按 `exchange_rate` 折算多币种 Stripe 手续费（未结算绝不伪造 `$0`）；包材成本以 `finance_cost_ledger_entries` 优先防 2× 重复且绝不回退客户售价；订单级 `getAdminFinanceOrders` 对跨单 `charge_allocations` 与跨单合箱按金额/件数精确分摊（零重复归集）；任何未知成本或缺汇率均标 `has_unknown_costs = true` 与 `contribution_margin_usd_cents = null`；CSV 导出强检 `finance.export` + 15 分钟内 `requireStaffMfa` + 公式中和 + `nosniff`。
   - **`RUX10` 费率发布前试算**：检测附加模块重复收费（`BLOCK_DUPLICATE_CHARGE`）、未知成本（`INCOMPLETE_UNKNOWN_COSTS`）、负毛利（`BLOCK_NEGATIVE_MARGIN`）、50 件部分抽检未检件 `$0` 计费与显式收货/保管操作成本、显式不存在 `cost_model_id` 返 `404`，草稿试算零自动改价，正式审批留归 `TASK-197B`。
   - **`PAGE-M01` 运营总览（`GET /staff/admin/overview`）**：实时待办队列、按 TTL 判旧的诚实监控健康态势（无探针/陈旧永标 `unknown` 非绿灯）、按角色安全裁剪（兼容 `template_admin` 与 `warehouse_admin`）。
3. **接口、路由、双语错误与工作台**：
   - `packages/core/http.ts`：`handleWave79ExceptionProfitRoutes`（8 条 `/staff/admin/*` 接口）。
   - `packages/core/authz-contract.ts` & `packages/core/portal-routes.ts`：`PAGE-M30` (`/admin/exceptions`) 接入，`staffTabs("admin", ["finance"|"support"|"template_admin"])` 保持零改动。
   - `packages/core/i18n/messages.ts`：新增 3 条双语错误码（固定键总数 `503`）。
   - `app/admin-exceptions.tsx` & `app/portal.tsx`：十类异常筛选/认领/升级/核验关闭/重开/转派与备注表单、物理存储去重面板、利润面板与 `RUX10` 试算表单。

## 3. 三轮独立只读审查记录
- 审查者：`research` 独立只读代理 `97f0f4f7-b879-48af-9c47-9cf26a8adf42`
- Round 1：`VERDICT: FAIL | 6 P0 / 6 P1 / 5 P2`（部分退款丢毛收入、未结算 Stripe 伪 `$0` 手续费、5 域状态枚举偏差、AI `unknown_pending`/测试/租户过滤、包材售价回退、`incident.resolution` jsonb 渲染、CSV MFA/权限、存储费用脱敏、测试单/跨币种/多成本维度完整度与分派校验）
- Round 2：`VERDICT: FAIL | 0 P0 / 2 P1 / 1 P2`（跨单 `charge_allocations` 与合箱分摊、包材台账与纸箱双计与测试单隔离、`reassign` 自定义 RBAC 仓域统一复用）
- Round 3 根因修复终审：**`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**

## 4. 完整 5 阶段 `scripts/gate.sh` 实测证据
1. `scripts/gate.sh python-contracts`：**PASS**（`264` 任务、`E1–E654`、`121` 页、`147` 用例、`82` AT、`67` 门禁、`51` 交易操作、`contract-check.test.py` **16/16 OK**）
2. `scripts/gate.sh node-checks`：**PASS**（`tsc --noEmit` 0 错误、`check:i18n` **503** 固定键完整）
3. `scripts/gate.sh database`（空库 `qcw_gate_w79`）：**PASS**（`001`–`084` 顺序应用、`docs/contracts/verify.sql` 与核心不可变触发器通过；已清理临时库）
4. `scripts/gate.sh build`：**PASS**（`QCW_DEMO=0 npx next build` 通过；已清理 `.next`）
5. `scripts/gate.sh integration`（一次性隔离库）：**PASS**（**490/490 PASS**，含 `tests/pkg11-wave79-exceptions-profit-analytics.test.mts` `T79-1`–`T79-5` 全部 5 组及三轮整改回归断言）
