# PKG-11 Wave 71 (`TASK-234` · `E609–E613`) 验证归档报告

## 1. 任务范围与基线
- **任务编号**：`TASK-234 / PKG-11`（`E609–E613` · `01–116` §§52/81/111.1/112 · `F04`/`F05`/`F07`/`UX-A02`/`T56` · `PAGE-M39`）
- **基线提交**：`3b70cd23a3abdf11edaf45f1a94f1347f12a023f`（`main`）
- **核心目标**：
  1. 建立跨四端（客户门户、仓库执行端、管理运营端、异步后台）的**六维只读事实时钟与业务不变量对账引擎**：`scope_coverage`（服务范围与任务）、`physical_custody`（实物状态与库位/交接/放行）、`region_address`（行政区划数据集与地址结构化）、`finance_merchant`（账务/应收/分摊/退款与多商户币种）、`evidence_device`（已发布报告产物/失效分享/媒体守恒/撤权设备）、`clocks_leases`（普通仓储计时/过期付款链/过期隐私导出/过期设备租约/耗尽后台任务）。
  2. 实现严格**去重差异队列与禁止无核验伪装已解决**状态机（`open -> acknowledged -> compensating -> pending_reverification -> verified_resolved | superseded_exception`），数据库 `55000` 触发器强制校验解决批次且禁止删除或未经核验改终态，只追加补偿流水 `reconciliation_compensation_actions` 强制 SoD。
  3. 交付合法受控补偿动作（含 `expire_stale_lease_or_session`、`stop_orphan_storage_clock`、`revoke_stale_payment_link`、`expire_stale_export_bundle`、`sync_receivable_paid_state`、`sync_batch_release_eligibility`、`open_order_block`、`create_support_escalation_ticket`、`record_manual_exception` + MFA 与 SoD），并在每次补偿后自动触发仅同维度/同作用域再次核验（不伪绿全站概览）。
  4. 提供多实体（法律主体 × 收款商户实例 × `USD`/`CNY` 币种）无笛卡尔乘积、默认剔除 `is_test` 测试订单的资金守恒核对视图，以及覆盖 8 类对象的跨端双向关联追踪图谱。

## 2. Pre-076 隔离备份恢复演练证据
- `git_sha`: `3b70cd23a3abdf11edaf45f1a94f1347f12a023f`
- `all_assertions_passed`: `true`
- `migrations_verified`: `75` (`001`–`075`)
- `immutable_triggers_verified`: `5`
- `dump_bytes`: `2176499`
- `dump_sha256`: `5f7cba418bbf3ca180ea5e371be31bcb5cadced0829c19592eb17ffe9f1f9c95`
- `manifest_sha256`: `6ea7bffef57c54d02229e39af325881448750bc476681a05edde3513add47ff3`
- `corrupt_backup_rejected`: `true`
- `rpo_seconds`: `1`
- `rto_ms`: `3352`

## 3. 数据库增量迁移与触发器保护（`076`）
- 新增 `packages/db/migrations/076_six_dim_reconciliation_and_compensation.sql`：
  - `reconciliation_scan_runs`（记录每次全量/定向/复验扫描元数据与维度健康汇总）
  - `reconciliation_discrepancies`（部分唯一索引 `uq_recon_disc_open_dedup` 活跃态去重、`55000` 触发器严禁删除并强制 `verified_resolved` 必须绑定有效 `resolution_run_id` 与 `resolved_at`）
  - `reconciliation_compensation_actions`（`55000` 只追加不可删除/篡改、DB 级 `CHECK (approved_by IS NULL OR approved_by <> executed_by)` 与复验批次外键）
- 严格未改动 `packages/db/migrations/001_*`..`075_*`、`docs/contracts/*`、`staffTabs("admin", ["finance"|"support"|"template_admin"])` 既有页签、`01–116` 冻结需求与 `## L04`（保持 `PRODUCTION_NOT_READY`）。

## 4. 实现清单
- `packages/core/six-dim-reconciliation.ts`：六维只读检测器（含 `outbound` 无库位实物经 `COALESCE(sl.warehouse_id, opc->opj.warehouse_id, psl.warehouse_id)` 仓库穿透归属、`dispatch_batches` `'paid'/'completed' -> 'quoted'` 联动回退、历史 `payments`+`refunds` 超额退款与零实收分摊漂移检出、`address_snapshots` 去 PII 脱敏引用）、fail-closed 仓管隔离与四维扫描约束、去重差异与受控 MFA/SoD 补偿自动复验、无笛卡尔乘积双路径分商户分币种守恒（默认剔除 `orders.is_test`）、严格 36 位 UUID 保护的 8 类对象全链路双向追溯。
- `packages/core/http.ts` + `packages/core/authz-contract.ts` + `packages/core/portal-routes.ts` + `packages/core/i18n/messages.ts`：接入 `/staff/admin/reconciliation/{overview,scans,scan,discrepancies,discrepancies/:id,acknowledge,compensate,cross-links,merchant-currency}` 路由（完整保留既有 `GET /staff/admin/reconciliation`）、`ADMIN_DIRECT_ROUTE_ROLES["/admin/reconciliation"]`、`admin-reconciliation` 门户视图（`PAGE-M39`）及 `468` 个固定双语键（新增 6 项对账错误码并复用 `WAREHOUSE_SCOPE_DENIED`）。
- `app/admin-reconciliation.tsx` + `app/portal.tsx` + `app/admin-finance.tsx` + `app/operations-desk.tsx`：对账中心界面（按角色收敛仓管默认四维扫描与隐藏 `/admin/finance` 跳转、补齐 `compensating` 状态筛选与 `approved_by` 双人复核录入、预期/现状 JSON 对照、双向跳转与分商户分币种表格）。
- `tests/pkg11-wave71-six-dim-reconciliation.test.mts` & `package.json`：`T71-1`–`T71-7` 覆盖初始未扫描 `unknown` 防伪绿（含定向扫描不伪绿全站）、六维扫描去重、`55000` 防伪解决触发器、各补偿动作真实落库与复验结案、`record_manual_exception` 双人复核 SoD、仓库隔离与空仓 fail-closed、非 UUID 编码零崩溃检索、多商户币种无笛卡尔乘积及测试订单隔离。

## 5. 独立只读审查记录
- 审查 Agent：`e3d10f19-7f5e-4d70-8c1b-323848fc617d`
- **Round-1**：`VERDICT: FAIL | 3 P0 / 7 P1 / 4 P2`（指出 `tickets` 不含 `created_by` 列、`cross-links` 缺 UUID 正则防护、`warehouse_admin` 空仓放行及 `scope_coverage`/`customer`/`report` 越权与 PII 姓名泄露、`'outbound'` 退库无库位状态、`'paid'/'completed'` 放行批次态、零实收分摊与历史超额退款漏检、定向扫描伪绿概览、`record_manual_exception` 强双人复核、`stop_dispatched` 参数与不可逆下调拦截、`payment_settlements × refunds` 笛卡尔膨胀与 UI 细节）。
- **Round-2**（全部 14 项根因修复并补齐 `T71-6`–`T71-7` 回归用例后复审）：**`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。

## 6. 五阶段全量门禁实测结果
- `scripts/gate.sh python-contracts`：**PASS**（`264 tasks (174 historical + 90 active), E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations`, `Ran 16 tests in 5.215s OK`）
- `scripts/gate.sh node-checks`：**PASS**（`tsc --noEmit` 0 errors；`check-i18n.mjs` `468 fixed keys`, `16 SEO routes paired`）
- `scripts/gate.sh database`：**PASS**（`qcw_gate_w71` 空库 `001`–`076` 全量应用 + `docs/contracts/verify.sql` + 核心不可变触发器校验通过）
- `scripts/gate.sh build`：**PASS**（`QCW_DEMO=0 npx next build` Next.js 16.4.5 编译与类型校验零错误）
- `scripts/gate.sh integration`：**PASS**（**450 / 450 PASS**, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 275061.26ms`，含 `tests/pkg11-wave71-six-dim-reconciliation.test.mts` 7/7、`pkg1-wave1` 6/6、`pkg9-wave57` 5/5、`pkg10-wave70` 5/5 与 `workflow.test.mts` 77/77）
