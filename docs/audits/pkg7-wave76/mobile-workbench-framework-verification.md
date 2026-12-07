# PKG-7 Wave 76（TASK-214 · E489–E493）手机端按权框架及已就绪作业（§87.5 / §114.4 / PAGE-H23 / T41 / G06）验收证据

- **任务编号**：`TASK-214`（`PKG-7 Wave 76 · E489–E493`）
- **开发与回退基线**：`ef543ee90c62e73bc17376eb4864af05af3636ec`（`main`）
- **独立只读审计**：`3d2c611e-9032-4206-aa2f-45ffb5e7e42c`（Round-1 识别 `2 P0 / 2 P1 / 5 P2`、Round-2 识别残余 `0 P0 / 1 P1 / 0 P2`，全部根因整改并补齐负向锁定测试后，Round-3 正式签发 **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**）
- **最终状态**：`待验收`（完整 5 阶段 `scripts/gate.sh` 全绿 **475/475 PASS**；历史 `001`–`080`、`docs/contracts/*`、`staffTabs("admin", ["finance"|"support"|"template_admin"])`、`scheduled_job_checkpoints` 10 行及 `## L04` `PRODUCTION_NOT_READY` 保持零破坏；无并发 `TASK-214B` 全业务移动签收越权）

---

## 1. Pre-081 隔离备份恢复演练与增量迁移 `081`

在写入 `081` 迁移前于基线 `ef543ee90c62e73bc17376eb4864af05af3636ec` 执行 `SOURCE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" node scripts/pre-migration-backup-restore.mjs`：

| 指标 | 实测结果 |
|---|---|
| `git_sha` | `ef543ee90c62e73bc17376eb4864af05af3636ec` |
| `migrations_verified` | `80` |
| `immutable_triggers_verified` | `5` |
| `dump_bytes` | `2231176` |
| `dump_sha256` | `2b83258da81cc094b583ef114f17a4b265e6a58d1bd083bc94cd8218142d42e1` |
| `manifest_sha256` | `6046fcc6c106dd2e6244a2b6780f10babd5bc2e579ec8d004d9a342796cb27ff` |
| `corrupt_backup_rejected` | `true` |
| `rpo_seconds` | `1` |
| `rto_ms` | `3785` |
| `all_assertions_passed` | `true` |

增量迁移 [081_mobile_workbench_sessions_and_offline_drafts.sql](../../../packages/db/migrations/081_mobile_workbench_sessions_and_offline_drafts.sql)：
1. `mobile_terminal_sessions`：记录员工移动端当前/历史终端工作模式（`fixed_capture_station` vs `handheld_mobile`）、绑定设备 `device_id`、仓库 `warehouse_id`、`auth_generation` 与 `active_lease_id`，通过部分唯一索引 `uq_mobile_terminal_active_user (user_id) WHERE status = 'active'` 约束单用户至多一个有效终端模式会话，并由 `55000` 触发器 `guard_mobile_terminal_sessions_no_delete` 禁止删除审计轨迹。
2. `mobile_offline_drafts`：按 `UNIQUE (user_id, client_draft_id)` 保存离线重连重验同步幂等台账与终态（`committed` / `rejected_permission` / `conflict_needs_pc`）及 PC 上下文交接路径 `pc_handoff_url`，由 `55000` 触发器 `guard_mobile_offline_drafts_immutable` 冻结写入，严禁二次篡改或删除。

---

## 2. 核心架构实现与审计整改证据

1. **服务端唯一按权能力矩阵与实时撤权（`packages/core/mobile-workbench.ts`）**：
   - `resolveLiveMobileAuthContext` 每次请求实时校验 `users.status` / `auth_version`、`sessions.revoked_at` / `expires_at` / `auth_version`、`staff_profiles` 在职与安全状态、`staff_roles` 及生效中自定义 RBAC 角色数（`staff_custom_role_assignments`），失效时即通过独立 `pool.query` 持久化撤回 `mobile_terminal_sessions` 与 `device_control_leases`（`live_auth_revocation`）并拒绝 `403 MOBILE_SESSION_REVOKED`。
   - 集成 `computeEffectiveStaffPermissions` 与 `resolveScopedWarehouses`（交集仓库范围与自定义权限），并在降权/缩仓时即时撤销原有效 `fixed_capture_station` 会话与 `device_control_leases`（`permission_downgrade` / `warehouse_scope_downgrade`）。
   - `deriveMobileCapabilities` 与底层域服务守卫严格一致：`receiving_intake` 仅对实际作业岗 `receiver`/`warehouse_admin` 开放，`scan_lookup` 区分 `waybill_lookup_enabled`，`exception_report` 细分为 `receiving_exception_enabled`（收货异常）与 `incident_report_enabled`（实物事故），`TASK-214B` 六项库内出库动作（`putaway` / `move` / `stocktake` / `pick` / `pack` / `handover`）全部保持 `enabled: false, gated_by: "TASK-214B"` 并恒拒绝 `403 MOBILE_CAPABILITY_NOT_GRANTED`。
2. **固定摄影模式 vs 手持模式严格物理与数据隔离（§87.5 / §114.4）**：
   - `switchMobileTerminalMode` 持锁 `lock(db, "mobile_session:" + ctx.liveActor.id)` 防止并发竞态，进入 `fixed_capture_station` 强制校验已批准 `device_id` 及设备归属仓库一致（`WAREHOUSE_DEVICE_MISMATCH`）；切回 `handheld_mobile` 时若仍持有有效 `device_control_leases` 且未传 `release_active_lease: true`，硬阻断 `409 MOBILE_MODE_HANDOFF_REQUIRED`。
   - `assertHandheldModeReady` 保护全部手持读/写端点（`/scan` / `/receiving/intake` / `/exceptions` / `/inbox` / `/inbox/:id/read` / `/offline-drafts/sync`），固定模式下统拒 `409 MOBILE_MODE_HANDOFF_REQUIRED`；`getMobileWorkbenchHome` 在固定模式下完全裁剪个人收件箱与离线草稿，`app/warehouse-mobile.tsx` 亦跳过 `/staff/mobile/inbox` 拉取并仅渲染机位安全态势与显式释放交接表单。
3. **跨仓隔离与真实域委托 + T41 离线草稿重连重验**：
   - `mobileScanCode`（覆盖包裹、实物、确认样铅封、库位、出库发运单、入库预报关联包裹）、`mobileReceiveParcel`（缺省 `warehouse_id` 绑定操作员已授权仓库防跨仓 bin 回退，并落库前再检实际包仓归属）与 `mobileReportException`（`package_id` 及遵循 `createIncident` `item_id` 优先解析且校验双传一致）全量强制 `assertMobileWarehouseScope`。
   - `syncMobileOfflineDrafts` 使用单条 `SAVEPOINT` 执行并写入 `mobile_offline_drafts`：重复 `client_draft_id` 返回 `deduped: true`；版本冲突记录 `conflict_needs_pc` 与 `/wh/identify?package_id=...`；离线后被降权记录 `rejected_permission`；批内遇撤权 `MOBILE_SESSION_REVOKED` 直接向上抛出 `403`。
4. **入口、路由与双语工作台**：
   - `packages/core/http.ts`（`handleWave76MobileWorkbenchRoutes`）全部写入均经 `extraWrite` 强制 CSRF 与幂等键校验；
   - `packages/core/portal-routes.ts` & `app/portal.tsx` 挂载 `PAGE-H23`（`/wh/mobile-capture` -> `WarehouseMobileDesk`），并补齐 `5` 项 `MOBILE_*` 双语错误码（`497` 固定键配对通过）；前端增加到仓备注 `condition_note`、机位选择器 `device_id`、按账号隔离 `localStorage` 键及异常捕获。

---

## 3. 五阶段全量宿主机门禁实测结果

| 门禁阶段 | 执行命令与实测输出 | 结论 |
|---|---|---|
| `python-contracts` | `scripts/gate.sh python-contracts`（264 任务 / `check.py` / `contract-check.test.py` `16/16 OK`） | **PASS** |
| `node-checks` | `scripts/gate.sh node-checks`（`tsc --noEmit` 0 错、`check:i18n` `497` 固定键 / `16` SEO 对通过） | **PASS** |
| `database` | 空库 `qcw_gate_w76` 顺序执行 `001`–`081` + `docs/contracts/verify.sql` + 核心不可变触发器校验通过 | **PASS** |
| `build` | `QCW_DEMO=0 npx next build` 生产构建零错误通过 | **PASS** |
| `integration` | `TEST_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" scripts/gate.sh integration` **475/475 PASS**（`0 fail / 0 skipped`, 含 `T76-1`–`T76-5`） | **PASS** |
