# PKG-11 Wave 81（TASK-197B · E629–E631 · 商业批准与正式配置准备）核验证据

- **任务编号**: `TASK-197B`（`PKG-11 Wave 81 · E629–E631`）
- **候选基线 SHA**: `fe273f0ce293a2f285ff8cb029ff671166bac422`（`fe273f0`）
- **权威依据**: `01–116` §10 / §11 / §43 / §85 / §108.1–108.4 / §112.2、R06、`BUSINESS_APPROVED` 与 `PRODUCTION_APPROVED` 分离
- **诚实签收边界**:
  - 本轮交付商业批准**治理门禁**软件实现：8 域就绪探针、配置/能力指纹、候选包准备、业务负责人 MFA + SoD 裁决、漂移自动失效，以及数据库层硬锁 `PRODUCTION_NOT_READY`。
  - **真实 `BUSINESS_APPROVED` 尚未签发**：须由真实业务负责人本人基于 `TASK-199B` 真实实仓工时（R06 `real_physical_trial`）、`TASK-239` RUX10 试算及 `TASK-240` 真实实仓班次证据批准；`TASK-240` 当前仍为 `待认领`。
  - 生产启用归口 `TASK-243`；本任务任何路径均不能写入 `PRODUCTION_APPROVED`。`## L04` 未改动。
  - 因此台账记为 **`待联调`**（`AGENTS.md §5.3`），不记 `待验收` / `已完成`。

## 1. 交付范围与改动文件

| 文件 | 说明 |
|---|---|
| `packages/db/migrations/085_commercial_approval_readiness.sql` | 新增 `commercial_approval_packages`（仅追加迁移，`001`–`084` 零改动） |
| `packages/core/commercial-approval.ts` | 就绪探针、概览、准备候选包、业务负责人裁决 |
| `packages/core/http.ts` | `GET /staff/admin/commercial-approval/overview`、`POST /staff/admin/commercial-approval/packages`、`POST /staff/admin/commercial-approval/packages/:id/decide` |
| `packages/core/authz-contract.ts` | `commercial_approval.read` / `.prepare` / `.decide`（MFA + `prepared_by` SoD） |
| `packages/core/i18n/messages.ts` | 新增 3 个双语错误码，固定键 `503 → 506` |
| `app/admin-config-inventory.tsx` | `/admin/config` 内嵌商业批准面板（`staffTabs` 零改动） |
| `tests/pkg11-wave81-commercial-approval-197b.test.mts` | `T81-1`–`T81-5`，已注册 `test:integration` |
| `package.json` | 注册新测试文件 |

## 2. 迁移前备份恢复演练（085 前）

`SOURCE_DATABASE_URL=… node scripts/pre-migration-backup-restore.mjs` → **PASS**

- `git_sha`: `fe273f0ce293a2f285ff8cb029ff671166bac422`
- `migrations_verified`: 84；`immutable_triggers_verified`: 5
- `dump_sha256`: `6b11c58362b69d72c9226419e6d589a8fdc7629cba4baded72bb30212b0c4097`
- `manifest_sha256`: `b036f37e3ba462757baeafb1faef252655826242b356e0f197196fb74bb4b076`
- `corrupt_backup_rejected`: true；`rpo_seconds`: 1；`rto_ms`: 3315；`all_assertions_passed`: true

## 3. 设计不变量

1. **8 域就绪探针**：主体与收款商户、价格表与成本模型、产能 SLA、普通与金样仓储、运费模板（含已发布版本 `freight_rate_template_versions`）与仓库能力、报告模板、条款/隐私及保留策略、R06 + RUX10 证据；另把全部 `app_config` 纳入快照。
2. **配置/能力指纹**：对全部域快照计算 SHA-256；候选包生成后指纹不可变（触发器锁定）。
3. **漂移失效**：已批准包指纹与实时指纹不一致，或实时前置不再齐备时，概览返回 `REAPPROVAL_REQUIRED_CONFIG_DRIFT`；审批过期候选包返回 `409 COMMERCIAL_CONFIG_DRIFT_DETECTED`。
4. **前置齐备才可批准**：缺任一域、R06 非 `real_physical_trial` 或未 `READY_FOR_197B_BUSINESS_REVIEW`（`isolated_benchmark` 被 083 的 CHECK 禁止标记就绪）、RUX10 非 `PASS_PREFLIGHT_DRAFT_ONLY` 或检出重复收费/负毛利、缺 `shift_trial_evidence_ref` 时，返回 `409 COMMERCIAL_APPROVAL_PREREQUISITES_INCOMPLETE`。DB CHECK `chk_commercial_approval_business_requirements` 双重兜底。
5. **MFA + SoD**：裁决要求 15 分钟内员工 MFA；`approved_by <> prepared_by`（服务层 `403 COMMERCIAL_APPROVAL_SOD_VIOLATION`，DB CHECK `chk_commercial_approval_sod`）。批准须填写不少于 12 字符的业务负责人确认声明，驳回须填写不少于 5 字符的说明。
6. **生产态硬锁**：`production_release_state` CHECK 只允许 `PRODUCTION_NOT_READY`。
7. **不可变审计**：触发器 `guard_commercial_approval_packages_immutable`（SQLSTATE `55000`）禁止删除，禁止修改快照/证据引用/准备人，终态不可改，`BUSINESS_APPROVED` 只能转 `SUPERSEDED` 且不可改审批元数据（含 `decision_note`），并禁止 `DRAFT_CANDIDATE` 直接转 `SUPERSEDED`。
8. **单一有效批准**：部分唯一索引 `uq_commercial_approval_single_active`；新批准先将旧批准置为 `SUPERSEDED`；所有写操作持有 `commercial_approval:197b` 咨询锁。
9. **重复编号**：`package_code` 重复返回 `409 CONFLICT`。
10. **RBAC**：`super_admin` 准备与裁决；`finance` / `reviewer` 只读；其他员工 `403`。

## 4. 门禁前自审整改

- 测试夹具对齐真实约束（`legal_entities.service_address` / `entity_type='company'`、`merchant_instances.external_account_id`、`pricing_books` SoD、`report_templates.template_kind`、`privacy_retention_policies.erasable_mode`、运费枚举）。
- UI：删除硬编码的批准声明与驳回说明，改为显式裁决表单（裁决结果、班次实证编号、业务负责人声明、说明）；展示缺失前置明细；概览错误如实渲染 `ErrorBlock`。
- 服务：指纹纳入运费模板已发布版本与 `qa_hourly_rate_cents`；已批准状态下实时前置不齐备也判定漂移；`package_code` 重复返回 `409`。
- DB：触发器追加锁定 `decision_note`，并禁止 `DRAFT_CANDIDATE → SUPERSEDED`。
- 权限契约：`authz-contract.ts` 登记 `commercial_approval.*`。
- 测试：新增 `isolated_benchmark` R06 反向用例（标记缺失并拒绝批准 `409`），以及篡改 `decision_note` 的 `55000` 用例。

## 5. 自动化用例

| 用例 | 覆盖 |
|---|---|
| `T81-1` | 前置不齐时如实返回 `PENDING_BUSINESS_OWNER_APPROVAL`，批准 `409`，驳回需说明 |
| `T81-2` | 8 域齐备 + 真实 R06 + 通过的 RUX10：`isolated_benchmark` 被拒；自批 `403` SoD；无 MFA `403`；独立负责人批准成功且生产态保持 `PRODUCTION_NOT_READY` |
| `T81-3` | 仓库能力变化后转为 `REAPPROVAL_REQUIRED_CONFIG_DRIFT`，过期候选包 `409 COMMERCIAL_CONFIG_DRIFT_DETECTED` |
| `T81-4` | DB 拒绝 `PRODUCTION_APPROVED`；篡改声明/说明及删除均为 `55000` |
| `T81-5` | finance/reviewer 只读、不可准备；inspector `403`；受保护后台标签不变；3 个双语错误码已登记 |

## 6. 门禁实测

1. `scripts/gate.sh python-contracts`：**PASS**（264 任务、`E1–E654`、121 页、147 用例、82 AT、67 门禁、51 交易操作、`16/16 OK`）
2. `scripts/gate.sh node-checks`：**PASS**（`tsc --noEmit` 0 错误，`check:i18n` **506** 固定键）
3. `scripts/gate.sh database`（空库 `qcw_gate_w81`）：**PASS**（`001`–`085`、`verify.sql`、核心不可变触发器；临时库已删除）
4. `scripts/gate.sh build`：**PASS**（`QCW_DEMO=0 npx next build`；`.next` 已清理）
5. `scripts/gate.sh integration`（一次性隔离库）：**PASS**（**500/500**，0 失败 / 0 跳过，含 `T81-1`–`T81-5`）

## 7. 独立只读审查

> [!WARNING]
> **独立审查待补。** 2026-12-08 23:15Z 与 2026-12-09 04:32–04:33Z 先后用默认、`pro` 和 `flash` 模型发起独立只读审查（`9314ada4-…`、`6a0099d7-…`、`02b9887b-…`），均返回 `RESOURCE_EXHAUSTED (429)` 审查配额耗尽，没有产出审查结论。第 4 节自审只作为临时证据，**不能替代独立 Reviewer 的 `PASS`**。配额恢复后须补做独立审查，并按审查结论根因整改后更新本节。

## 8. 待补事项与回退

- 待补：独立 Reviewer 审查；真实业务负责人基于 `TASK-240` 真实班次证据签发 `BUSINESS_APPROVED`；生产启用归 `TASK-243`。
- 回退点：`fe273f0`。`085` 为仅追加迁移，已应用环境的修正通过新增迁移前向恢复，不改写 `085`。
