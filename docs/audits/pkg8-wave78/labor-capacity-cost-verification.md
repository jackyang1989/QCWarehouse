# PKG-8 Wave 78（TASK-199B · E514–E516 · 真实工时、动态负荷和成本复验）核验证据

- **任务编号**: `TASK-199B`（`PKG-8 Wave 78 · E514–E516`）
- **基线提交**: `373a330e377c7d9b7ba4b0ae22053f8b063cd45c`（`373a330`）
- **权威依据**: `01–116` §10 / §11 / §31 / §43 / §82 / §89、`PAGE-M36` (`/admin/dispatch`)、`RUX08` / `R06` / `AT-53` / `T31` / `T118`
- **诚实交付边界**: 本轮完成软件侧全栈实现、DB 不可变与防伪约束、双轮独立只读审查及 5 阶段统一门禁；真实物理样品与真机/实仓工位计时样本须在真实仓库现场实测补齐，商业定价与 SLA 正式批准严格归口 `TASK-197B`。台账记 **`待联调`**（按 `AGENTS.md §5.3` 允许下游 `TASK-239` / `TASK-240` 在隔离环境继续推进，实仓真机验证另行留证）。

## 1. Pre-083 隔离备份/还原预检
- 命令：`SOURCE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" node scripts/pre-migration-backup-restore.mjs`
- 结果：**PASS**
  - `git_sha`: `373a330e377c7d9b7ba4b0ae22053f8b063cd45c`
  - `migrations_verified`: `82`
  - `immutable_triggers_verified`: `5`
  - `dump_bytes`: `2248118`
  - `dump_sha256`: `b40772d63de2f8ef9a94eba7839b5a902508454227b77c739a9eb398de5338ea`
  - `manifest_sha256`: `88d7d32d5cc6bf5138c110c5409ffa55274dc6cf15606eef53b1c80d3fa115bb`
  - `corrupt_backup_rejected`: `true`、`rpo_seconds`: `1`、`rto_ms`: `6400`、`all_assertions_passed`: `true`

## 2. 交付范围与根因保障
1. **增量只追加 SQL 迁移**：`packages/db/migrations/083_labor_capacity_cost_verification.sql`
   - `labor_verification_campaigns`：DB 级防伪约束 `chk_labor_verif_campaign_no_fake_ready`（`evidence_mode = 'real_physical_trial' OR readiness_verdict <> 'READY_FOR_197B_BUSINESS_REVIEW'`）且强制 `commercial_approval_owner = 'TASK-197B'`。
   - `labor_verification_observations`：23 项 `activity_code` 与 `032` 对齐；`uq_labor_verif_obs_campaign_event` 禁止同一 `labor_time_event_id` 重复入账；`chk_labor_verif_field_evidence` 强制 `measured_field` 具备 `physical_sample_ref` 与设备/工位引用；`55000` 触发器 `guard_labor_verification_observations_immutable` 禁止更新/删除。
   - `labor_verification_snapshots`：`UNIQUE (campaign_id, snapshot_seq)` 与 `55000` 触发器 `guard_labor_verification_snapshots_immutable`。
2. **领域服务**：`packages/core/labor-cost-verification.ts`
   - 双向防伪与防污染守卫：`isolated_benchmark` 永禁录入 `measured_field` 且永不可达 `READY_FOR_197B_BUSINESS_REVIEW`；`real_physical_trial` 永禁录入 `simulated_software` 且快照计算防御性过滤 `simulated_software`。
   - `labor_time_events` 真实入账：仅接受 `completed`/`corrected`，拒绝 `estimated_baseline` 及未完成事件（`409 LABOR_VERIFICATION_EVENT_NOT_COMPLETED`），强制载荷 `provenance`/`device_id`/`workstation_id` 与事件实录一致且以事件硬件为准验证审批状态/启用工位与同仓归属，校验 `total_lead_seconds >= active + wait`。
   - 四桶 P50/P75/P90 统计（`active_labor`、`non_parallel_wait`、`background_system`、`total_lead`）+ 返工率/传输阻塞率 + `labor_baseline_assumptions` 漂移对比 + `capacity_sla_policies` 动态负荷预测（`normal`/`warn_70`/`review_85`/`pause_heavy_95`/`unknown`）+ `cost_models` 单位成本偏差（无发布模型时诚实输出 `unknown`，零自动改价/改 SLA）+ 必填工序未验证缺口清单。
   - 权限与脱敏：`super_admin`/`warehouse_admin`（按仓域隔离）写操作，`finance`/`reviewer` 只读；成本偏差严格按 `computeEffectiveStaffPermissions` 的 `finance.read_cost_profit` 脱敏；`computeLaborVerificationSnapshot` 持 `labor_verif:<campaignId>` 事务锁并校验 `draft|running` 状态。
3. **接口、路由、双语错误与工作台**：
   - `packages/core/http.ts`：`handleWave78LaborVerificationRoutes`（`GET /staff/admin/labor-verification/overview`、`POST /staff/admin/labor-verification/campaigns`、`POST /staff/admin/labor-verification/campaigns/:id/observations`、`POST /staff/admin/labor-verification/campaigns/:id/compute`）。
   - `packages/core/authz-contract.ts` & `packages/core/portal-routes.ts`：`PAGE-M36` (`/admin/dispatch`) 接入，`staffTabs("admin", ["finance"|"support"|"template_admin"])` 保持零变动。
   - `packages/core/i18n/messages.ts`：新增 3 条双语错误码（固定键总数 `500`）。
   - `app/admin-dispatch.tsx` & `app/portal.tsx`：按 `actor.roles` 区分读写视图（只读角色隐藏写入与重算并展示提示）、关联事件时不注入默认耗时、展示四桶分位/动态负荷告警/成本偏差或脱敏标识、单行 `computingId` 防双击重算。

## 3. 独立只读审查记录
- 审查者：`research` 独立只读代理 `b15e9522-f5d4-4f73-9be3-f874339af2ba`
- Round 1：`VERDICT: FAIL | 0 P0 / 3 P1 / 3 P2`（`real_physical_trial` 接受 `simulated_software`、关联事件硬件覆盖、UI 关联事件带入默认秒数、`total_lead_seconds` 静默钳制、UI 角色门禁/展示/防双击、快照计算缺活动状态检查）
- Round 2 根因修复复审：**`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**

## 4. 完整 5 阶段 `scripts/gate.sh` 实测证据
1. `scripts/gate.sh python-contracts`：**PASS**（`264` 任务、`E1–E654`、`121` 页、`147` 用例、`82` AT、`67` 门禁、`51` 交易操作、`contract-check.test.py` **16/16 OK**）
2. `scripts/gate.sh node-checks`：**PASS**（`tsc --noEmit` 0 错误、`check:i18n` **500** 固定键完整）
3. `scripts/gate.sh database`（空库 `qcw_gate_w78`）：**PASS**（`001`–`083` 顺序应用、`docs/contracts/verify.sql` 与全部核心不可变触发器通过；已清理临时库）
4. `scripts/gate.sh build`：**PASS**（`QCW_DEMO=0 npx next build` 生产编译与静态页生成通过；已清理 `.next`）
5. `scripts/gate.sh integration`（一次性隔离库）：**PASS**（**485/485 PASS**，含 `tests/pkg8-wave78-labor-capacity-cost-verification.test.mts` `T78-1`–`T78-5` 全部 5 组与回归断言）

## 5. 待实仓联调事项（不伪造通过）
- 在实际仓库环境下使用真实服装样品与已审批拍摄/扫码/工位设备，创建 `real_physical_trial` 活动并采集覆盖全部 7 项必填工序的 `measured_field` 样本，生成正式复验快照移交 `TASK-197B` 商业负责人审批与 `TASK-240` 班次验证。
