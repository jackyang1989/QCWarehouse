# PKG-11 Wave 74（TASK-236 · E620–E625）最终真实备份恢复及防复活（§68 / §92 / §111.2 / §115.10 / PAGE-M28 / OPS-01/02/04 / CAP28 / AT-80 / T145）验收证据

- **任务编号**：`TASK-236`（`PKG-11 Wave 74 · E620–E625`）
- **开发与回退基线**：`86ca18ab36345190630d5bc2f544a8a315a7002a`（`main`）
- **独立只读审计**：`bd652497-2517-43fb-b19a-60536fd7cd4f`（Round-1 识别 `2 P0 / 5 P1 / 4 P2` 并逐项根因整改后，Round-2 正式签发 **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**）
- **最终状态**：`待验收`（完整 5 阶段 `scripts/gate.sh` 全绿 **465/465 PASS**；历史 `001`–`078`、`docs/contracts/*`、`staffTabs("admin", ["finance"|"support"|"template_admin"])` 与 `## L04` `PRODUCTION_NOT_READY` 保持零破坏）

---

## 1. Pre-079 隔离备份恢复演练与增量迁移 `079`

在写入 `079` 迁移前于基线 `86ca18ab36345190630d5bc2f544a8a315a7002a` 执行 `SOURCE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" node scripts/pre-migration-backup-restore.mjs`：

| 指标 | 实测结果 |
|---|---|
| `git_sha` | `86ca18ab36345190630d5bc2f544a8a315a7002a` |
| `migrations_verified` | `78` |
| `immutable_triggers_verified` | `5` |
| `dump_bytes` | `2320769` |
| `dump_sha256` | `8575e155e1f8245d032fb39bb4e3e3efce1581776acde0be3c77a9b7dca225b5` |
| `manifest_sha256` | `e08447ec95810bfb16d0442e8995dffba9b70ee84786ec73b7a557bd584c5f1d` |
| `corrupt_backup_rejected` | `true` |
| `rpo_seconds` | `1` |
| `rto_ms` | `3278` |
| `all_assertions_passed` | `true` |

增量迁移 [079_backup_recovery_center_and_watermarks.sql](../../../packages/db/migrations/079_backup_recovery_center_and_watermarks.sql)：
1. `backup_policies`（预置 `primary_system_backup`）：持久化逻辑调度周期、日/周保留份数、独立异域存储目标实例 `backup_target_instance_id`、数据库备份模式（`logical_pg_dump` / `physical_wal_pitr`）、证据门禁只读 `pitr_verified`、`encryption_key_version` 与 `target_rpo_seconds` / `target_rto_seconds`。
2. `backup_runs`：记录无明文密钥清单（`excluded_secret_tables`）与 7 域真实水位摘要、`db_dump_sha256`、`manifest_sha256`、独立存储副本核验标记、缺失对象计数与状态机（配备 `55000` 触发器 `guard_backup_runs_immutable`，冻结 `integrity_verified`/`awaiting_restore_drill`/`restore_verified` 的清单、校验和、`db_dump_uri`、`independent_copy_storage_instance_id`、`encryption_key_version` 并禁止从 `restore_verified`/`expired` 逆向回退）。
3. `restore_verification_runs`：隔离恢复验证单（强约束 `outbound_side_effects_disabled = true` 与 `source_db_fingerprint <> target_db_fingerprint`），留存 `measured_rpo_seconds`、`measured_rto_ms`、`corrupt_backup_rejected`、`tombstone_replay_summary`、`watermark_reconciliation` 及 `domain_integrity_checks`（配备 `55000` 触发器 `guard_restore_verification_runs_immutable`）。
4. `production_restore_approvals`：正式环境恢复双人审批与 Ops Runbook 门禁表（DB 级 SoD 约束 `approved_by IS NULL OR approved_by <> requested_by` 及 `maintenance_mode_confirmed = true`，配备 `55000` 触发器 `guard_production_restore_approvals`）。

---

## 2. 核心架构与安全防御交付

1. **备份恢复中心与防复活防作假闭环**（[backup-recovery-center.ts](../../../packages/core/backup-recovery-center.ts)）：
   - `updateBackupPolicy` 与 `createLogicalBackupRun` 均强校验独立副本不得与活跃主存储同实例或同桶（`BACKUP_TARGET_SAME_AS_PRIMARY`）；`pitr_verified` 严禁在 `logical_pg_dump` 下开启（`BACKUP_PITR_UNSUPPORTED_FOR_LOGICAL`），在 `physical_wal_pitr` 下须有实际通过的 `pitr_wal_verified` 恢复验证记录方能置位；缺失对象预检失败自动落为 `failed`（绝不伪造绿灯）。
   - `collectDomainWatermarkSnapshot` 按真实数据库结构顺序采样覆盖财务（`payments` / `refunds` / `charge_items` / `receivable_obligations`）、32-Z 共存订单、REG16/运费、COM22 通知隐私、I18N20（保持公开语种严格 `2` 个，隔离第 3 语种 `enabled=false`）+ 报告事实与变体、AI23 用量与评测（`ai_invocations` / `ai_translation_jobs` / `ai_translation_eval_runs`）、对象存储与墓碑总览。
   - `executeIsolatedRestoreVerification` 强校验 `outbound_side_effects_disabled = true`、`target_db_fingerprint <> activeDb` 及 SHA-256 一致性（损坏/篡改包立即在 `pool.query` 事务外持久化 `failed` 并返 `422 BACKUP_INTEGRITY_MISMATCH`，锁表采用 `FOR NO KEY UPDATE` 避免死锁）；在非测试/非演示环境下强要求提交 `observed_dump_sha256`、`observed_manifest_sha256`、`restore_command_ref`、`corrupt_backup_rejected = true` 与 `isolated_zombie_counts` 实证，绝不凭空标绿。
   - `countResurrectedTombstoneZombies` 与 `replayRevocationTombstones` 全覆盖全部 10 类失效防复活墓碑（`device_revocation`、`staff_session_revocation`、`report_share_revocation`、`media_controlled_delete`、`customer_account_closure`、`customer_session_revocation`、`payment_link_revocation`、`whatsapp_consent_revocation`、`ai_cache_purge`、`privacy_deidentification`）。一旦任意维度或隔离报告检出 `> 0` 复活僵尸行，即于事务外持久化 `failed` 验证单（`TOMBSTONE_RESURRECTION_DETECTED`）、拒绝转正 `backup_runs` 亦不写入 `recovery_runs` 并返回 `422 TOMBSTONE_RESURRECTION_DETECTED`。
   - `getBackupRecoveryCenterOverview` 严格锚定最新备份批次、独立副本配置态与对应 `cap28_zero_resurrection = true` 验证单计算 `honest_status`；`requestProductionRestoreApproval` 强检验独立副本及零复活前置，经第二名 MFA `super_admin` 签发 5 步 `OPS_RESTORE_RUNBOOK_STEPS` 或驳回，不提供无审批一键覆盖生产入口。
2. **真实 PostgreSQL `pg_dump` + `pg_restore` CLI 端到端脚本与 `PAGE-M28` 控制台**（[verify-backup-restore-e2e.mjs](../../../scripts/verify-backup-restore-e2e.mjs) / [http.ts](../../../packages/core/http.ts) / [authz-contract.ts](../../../packages/core/authz-contract.ts) / [portal-routes.ts](../../../packages/core/portal-routes.ts) / [global-config-inventory.ts](../../../packages/core/global-config-inventory.ts) / [messages.ts](../../../packages/core/i18n/messages.ts) / [admin-backups.tsx](../../../app/admin-backups.tsx) / [portal.tsx](../../../app/portal.tsx)）：
   - `verify-backup-restore-e2e.mjs` 执行真实 `pg_dump --format=custom` → 字节篡改损坏包拒收（SHA-256 + `pg_restore --list`）→ 新建隔离空库（设置 `QCW_DISABLE_OUTBOUND=1`）执行 `pg_restore` → 核对迁移数/不可变触发器/7 域水位一致及全部 10 类墓碑零僵尸 → `finally` 清理临时库与文件并输出实测 RPO/RTO JSON。
   - 开放 `/staff/admin/backups/{overview,policy,runs,runs/:id/verify-restore,restore-approvals,restore-approvals/:id/decide}`（`super_admin` + `MFA` + CSRF/幂等），注册 `PAGE-M28 /admin/backups` 至 Config Inventory `worker_backups` 域（`staffTabs("admin", ["finance"|"support"|"template_admin"])` 严格不变），补齐 8 个双语错误码（`487` 固定键全量配对）。

---

## 3. 全量验证与独立审计结论

1. **Wave 74 专项套件 `T74-1`–`T74-5`（[tests/pkg11-wave74-backup-recovery-anti-resurrection.test.mts](../../../tests/pkg11-wave74-backup-recovery-anti-resurrection.test.mts)）**：`5/5 PASS`（包含真实 `pg_dump`+`pg_restore` CLI E2E 演练、生产证明门禁、同桶拒收、`TOMBSTONE_RESURRECTION_DETECTED` 负向阻断与 10 类墓碑重放防复活），跨 Wave 回归套 `98/98 PASS`（0 fail, 0 skip）。
2. **Round-2 独立只读审计（`bd652497-2517-43fb-b19a-60536fd7cd4f`）**：**`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。
3. **完整 5 阶段 `scripts/gate.sh`（Round-2 修复后实测）**：
   - `python-contracts`：`264 tasks (174 historical + 90 active), E1–E654, 121 pages, 147 cases, 82 AT, 67 gates, 51 ops`, 16 negative regression tests OK (`5.298s`)
   - `node-checks`：`tsc --noEmit` 0 errors，`check:i18n` `487 fixed keys (en-US/zh-CN complete, 0 placeholder mismatches, 16 SEO routes paired)`
   - `database`：空库 `qcw_gate_w74` 从 `001`–`079` 顺序迁移 + `docs/contracts/verify.sql` + 核心不可变触发器检查全过
   - `build`：`QCW_DEMO=0 npx next build`（Next.js 16.4.5 Turbopack）0 errors
   - `integration`：独立临时库 `qcw_test-gate-1796600039-80805` 全量 **465/465 PASS**（0 fail, 0 cancelled, 0 skipped, `279.16s`）
