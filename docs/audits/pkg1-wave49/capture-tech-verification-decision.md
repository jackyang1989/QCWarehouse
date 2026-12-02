# PKG-1 Wave 49（`TASK-189A` · §113.3）早期真实摄影技术验证与路线决策门禁归档证明

- **任务编号**：`TASK-189A / PKG-1 · E249–E255`（前置依赖：`TASK-175`）
- **基线提交（Pre-057 Rollback Baseline）**：`3467286b9b94cb9d210d1d13e7e4013fb5b01225`
- **台账当前状态**：`待联调`（**`PENDING_REAL_HARDWARE`** —— §113.3 验证探针、防伪门禁与路线决策软件架构已完成全量门禁验证与双轮审计签发；物理 iPhone + Android + PC 实仓 Wi-Fi 真机实测仍需现场硬件执行，严禁虚构 `approved_with_real_devices`）
- **依据 `AGENTS.md` §5.3 / §6**：下游 `TASK-189`（无线摄影三通道实施）可基于已验证的隔离 `device_test` 夹具、权限与表结构推进软件开发，真机选型最终拍板与正式投产留待现场实机验证补录证据。

---

## 1. Pre-057 隔离备份与恢复演练

在 `qcw_test` 上执行 Pre-057 隔离备份与恢复验证（`DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" npm run ops:backup-verify`，退出码 `0`）：

| 指标 | 实测值 |
|---|---|
| `git_sha` | `3467286b9b94cb9d210d1d13e7e4013fb5b01225` |
| `migrations_verified` | `56` |
| `immutable_triggers_verified` | `5` |
| `dump_bytes` | `3416444` |
| `dump_sha256` | `69e44f4bb6041f2147a89a762688ed2018919f42bcef0428d12e4ffa30dc674b` |
| `manifest_sha256` | `92d6c0c5279988d1e5f804baee7f1977873b227e81bbfa09f30574fd28507f9c` |
| `corrupt_backup_rejected` | `true` |
| `invalid_constraints` | `0` |
| `rpo_seconds` / `rto_ms` | `1` / `3574` |
| `all_assertions_passed` | `true` |

---

## 2. 增量迁移 `057` 与空库核验

- **增量脚本**：[057_capture_tech_verification_spike.sql](file:///Users/jianouyang/Project/qcwarehouse/packages/db/migrations/057_capture_tech_verification_spike.sql)（`001`–`056` 零改动）：
  - `capture_tech_verification_runs`：携带 `chk_capture_verif_real_hw`、`chk_capture_verif_no_canvas_pass`、`chk_capture_verif_no_ls_pass`、`chk_capture_verif_platform_mode_align` 四道硬 CHECK 约束及 `guard_capture_tech_verification_runs_immutable` 只追加触发器（`SQLSTATE '55000'`）。
  - `capture_route_decisions`：携带 `chk_capture_decision_native_platforms`、`chk_capture_decision_native_consistency`、`chk_capture_decision_real_refs`（含 `approved_at IS NOT NULL`）与 `guard_capture_route_decisions_immutable` 只追加触发器（`SQLSTATE '55000'`）。
- **空库与测试库验证**：临时空库 `qcw_t189a_empty_r2` 顺序执行 `001`–`057` 与 `docs/contracts/verify.sql` 全绿并通过 `qcw_test` 重建核验（`MIGRATION_057_R2_VERIFIED`）。

---

## 3. 核心交付物清单

- **领域引擎**：[capture-tech-verification.ts](file:///Users/jianouyang/Project/qcwarehouse/packages/core/capture-tech-verification.ts)
  - `getCaptureTechVerificationOverview`：实时盘点活跃仓/工位/已登记设备/目标对象存储，基于全量非实验室真机候选集（不被 `LIMIT 50` 展示分页截断）计算 `real_hardware_gate` 与 `status_badge`（无真机齐备前诚实输出 `PENDING_REAL_HARDWARE`）。
  - `issueIsolatedCaptureProbeCommand`：强制 `source_type = 'device_test'`、`evidence_purpose = 'device_test'`、`org_id IS NULL` 且锁死 `capture_params.probe_only = true`，预校验仓库/工位/已批准设备归属，绝不触发或污染真实客户订单/包裹/实物/账单。
  - `recordCaptureTechVerificationRun`：MFA 保护实机录入，API + DB 双层拦截 Canvas 截图冒充高清原图、拦截 `localStorage` 冒充持久化、拦截实验夹具冒充 `passed_real_hardware`，校验 `media_evidence_records` + `storage_objects` 就绪态/`device_test` 隔离与 `verified_sha256`，并校验平台-模式匹配。
  - `recordCaptureRouteDecision`：MFA + 双人职责分离（SoD）+ 签收前复验引用证据完整性 + 规范化 `required_native_platforms`，无三端真机齐备严禁签发 `approved_with_real_devices`。
- **RBAC / HTTP / i18n / UI**：
  - [authz-contract.ts](file:///Users/jianouyang/Project/qcwarehouse/packages/core/authz-contract.ts)：注册 `capture_verification.read`、`capture_verification.record`、`capture_verification.decide`。
  - [http.ts](file:///Users/jianouyang/Project/qcwarehouse/packages/core/http.ts)：挂载 `/staff/admin/capture-verification/overview`、`/probe-command`、`/runs`、`/decisions`。
  - [messages.ts](file:///Users/jianouyang/Project/qcwarehouse/packages/core/i18n/messages.ts)：新增 7 个 Wave 49 双语错误码（`305 fixed keys`）。
  - [admin-capture-verification.tsx](file:///Users/jianouyang/Project/qcwarehouse/app/admin-capture-verification.tsx)、[operations-desk.tsx](file:///Users/jianouyang/Project/qcwarehouse/app/operations-desk.tsx)、[admin-media.tsx](file:///Users/jianouyang/Project/qcwarehouse/app/admin-media.tsx)：提供 PC 原生能力探针探测、显式逐项能力采集与基础设施关联表单、`device_test` 探针签发及路线决策签收工作区（向 `super_admin` / `warehouse_admin` / `reviewer` 开放，且 `adminTabs` 零改动）。
- **专项测试**：[pkg1-wave49-capture-tech-verification.test.mts](file:///Users/jianouyang/Project/qcwarehouse/tests/pkg1-wave49-capture-tech-verification.test.mts)（`T49-1`–`T49-6`，6/6 PASS）。

---

## 4. 全量宿主机门禁与独立双轮审计结果

- **末次代码/测试编辑后宿主机全量门禁**：
  - `npm run check`（`tsc --noEmit`）：0 错误
  - `npm run check:i18n`：`305 fixed keys`（`en-US`/`zh-CN` 完整、0 占位符不匹配、16 SEO 路由成对）
  - `python3 docs/contracts/check.py`：通过（264 任务 / 67 门禁）
  - `python3 tests/contract-check.test.py`：`16/16 OK`
  - `QCW_DEMO=0 npx next build`：Next.js 16.4.5 生产构建通过
  - `TEST_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" npm run test:integration`：**332/332 PASS**（`fail 0`、`skipped 0`、`duration_ms 168393.911375`）
- **两轮独立只读代码复审**：
  - Round 1（`dc93dd2f-6450-47e1-8016-4a9e5d32cf9d`）：`VERDICT: FAIL | 0 P0 / 5 P1 / 3 P2`，全部已在根因层修复并加锁回归。
  - Round 2（`292fdddf-8b2c-4c87-bc6e-a3cbe792e190`）：**`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。

---

## 5. 物理真机现场联调 Runbook（待现场硬件执行后解除 `PENDING_REAL_HARDWARE`）

1. 在实仓 Wi-Fi 环境下准备已审批物理机位（iPhone Safari / Android Chrome / 仓库 PC）。
2. 通过 `/admin/media`（「早期摄影探针 (189A)」页签）或 `/admin/operations` 为每台设备签发 `device_test` 隔离探针命令，执行高清静态拍照、连续视频、WebRTC 局域网预览、OPFS/IndexedDB 离线落盘、直传对象存储与断网迟传恢复验证。
3. 由硬件技术员持 MFA 真实录入 `is_real_hardware=true` 且绑定各自验证就绪的 `still_media_evidence_id` 的实测记录。
4. 由另一名具备 `capture_verification.decide` 权限与 MFA 的独立评审员（`reviewer` / `super_admin`）核对三端运行 ID 并签收 `approved_with_real_devices`；若实测中 Safari 或 Chrome 退化为 Canvas 截图或存储受限，按实测失败记录直接锁定轻量原生 iOS AVFoundation / Android CameraX 分支。
