# PKG-10 Wave 77（TASK-214B · E580–E585）移动端全业务签收（CAP13 / CAP17 / COM03–06 / COM19 / R08 / AT-69 / T134 / PAGE-H23）验收证据

- **任务编号**：`TASK-214B`（`PKG-10 Wave 77 · E580–E585`）
- **开发与回退基线**：`b992f9705a48fdba3686949e1d54009a40c592c8`（`main`）
- **独立只读审计**：`3c16186d-34d7-4c8d-ab06-51d24fcf3393`（Round-1 识别 `1 P0 / 4 P1 / 3 P2`、Round-2 识别 UI 渠道枚举残余 `0 P0 / 1 P1 / 0 P2`，逐项根因整改并补齐负向锁定测试后，Round-3 正式签发 **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**）
- **最终状态**：`待验收`（完整 5 阶段 `scripts/gate.sh` 全绿 **480/480 PASS**；历史 `001`–`081`、`docs/contracts/*`、`portal-routes.ts`、`staffTabs("admin", ["finance"|"support"|"template_admin"])`、`scheduled_job_checkpoints` 10 行及 `## L04` `PRODUCTION_NOT_READY` 保持零破坏）

---

## 1. Pre-082 隔离备份恢复演练与增量迁移 `082`

在写入 `082` 迁移前于基线 `b992f9705a48fdba3686949e1d54009a40c592c8` 执行 `SOURCE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" node scripts/pre-migration-backup-restore.mjs`：

| 指标 | 实测结果 |
|---|---|
| `git_sha` | `b992f9705a48fdba3686949e1d54009a40c592c8` |
| `migrations_verified` | `81` |
| `immutable_triggers_verified` | `5` |
| `dump_bytes` | `2244142` |
| `dump_sha256` | `ae8e09b6bd8425cd1578aae1fe4881cccf9ee5e8c0f0706818702780d782ea7a` |
| `manifest_sha256` | `1cfae0fb760edaf35bdab44f439011d84b624735fdaa88cd91611439107e8170` |
| `corrupt_backup_rejected` | `true` |
| `rpo_seconds` | `1` |
| `rto_ms` | `3716` |
| `all_assertions_passed` | `true` |

增量迁移 [082_mobile_full_operations_offline_drafts.sql](../../../packages/db/migrations/082_mobile_full_operations_offline_drafts.sql)：
- 只追加扩展 `mobile_offline_drafts.draft_kind` 检查约束，支持 `'scan_note'` / `'receiving_intake'` / `'exception_report'` / `'putaway_move'` / `'stocktake_scan'` / `'pick_scan'`，继续保留 `55000` 不可变触发器与 `(user_id, client_draft_id)` 唯一幂等键；打包、封箱、运单登记与出库扫描交接保持严格在线执行（严禁离线绕过付款与冻结守卫）。

---

## 2. 核心实现与审计整改证据

1. **全业务真实消费者接入与按权动态能力矩阵（`packages/core/mobile-workbench.ts`）**：
   - `deriveMobileCapabilities` 解锁 `inventory_putaway_move`（`warehouse.move`）、`stocktake`（`receiver`/`warehouse_admin`/`super_admin`，并强制标注 `approval_pc_sod_only: true` 严禁绕过 PC 独立复核 SoD）、`picking_packing`（`logistics.pick_pack`，支持 `COM03` 自定义理货/拣货 RBAC 账号）及 `outbound_handover`（细分 `waybill_register_enabled: logistics.dispatch` 与 `handover_scan_enabled: logistics.handover`）。
   - `resolveLiveMobileAuthContext` 强制 `actor.kind === "staff"` 且校验 `sessions.kind = 'staff'` 及会话存在性（失配即 fail-closed `403 MOBILE_SESSION_REVOKED` 并持久吊销 `mobile_terminal_sessions` 与 `device_control_leases`），杜绝客户会话越权提权。
2. **上架移库、盘点与跨仓防越权闭环**：
   - `mobileExecutePutawayMove` 复用 `executePutawayMove`（保留冻结、容量、分区与跨仓硬守卫），校验 `item_id`/`location_id`/`container_id` 仓域一致性并落库 `mobile_putaway_move` 审计（含 `reason`）。
   - `resolveStocktakeWarehouseScope` / `assertStocktakeMobileScope` 联合解析 `stocktakes.scope->'location_ids'` 与 `stocktake_items` 全量仓域集合并在无仓或含越权仓时 fail-closed 拒收 `403 MOBILE_WAREHOUSE_SCOPE_DENIED`（封堵空仓/混仓盘点越权提交与自动审批）；`mobileScanStocktakeItem` 额外硬阻断跨物理仓 `actual_location`（`409 CROSS_WAREHOUSE_MOVE_FORBIDDEN`）；`listScopedStocktakesInternal` 将状态与仓域过滤下推至 SQL `WHERE`（在 `LIMIT` 之前），彻底杜绝列表饥饿。
3. **拣货打包、错拣留痕、人工运单与付款/冻结交接门禁（`packages/core/http.ts` / `packages/core/outbound-packing.ts`）**：
   - `mobilePickScanIsolated`、`mobileRegisterCartonWaybillIsolated`、`mobileHandoverCartonIsolated` 均遵循先鉴权/模式隔离/仓域守卫、再经 `runIdempotentExternal` 委托 `*Isolated` 域服务的架构：`MisPickError`（`409 MIS_PICK_ITEM_MISMATCH`）及离线错拣均落库 `outbound_pick_scan_events ('mis_pick_rejected')`；未付款/冻结/争议出库单在移动端被真实 `assertOutboundJobReadyForHandover` 硬阻断；付款结清后移动端扫描交接准确扣减在库状态为 `'outbound'`、停表 `storage_custody_clocks ('dispatched_stopped')` 并阻断重复交接；所有移动端列表与回执对非财务角色严格剥离成本字段。
4. **并发幂等离线同步与前端工作台（`app/warehouse-mobile.tsx`）**：
   - `syncMobileOfflineDrafts` 持用户级并发锁 `lock(db, "mobile_offline_sync:" + ctx.liveActor.id)` 杜绝 `23505` 并发竞态，单条 `SAVEPOINT` 原子执行 `putaway_move` / `stocktake_scan` / `pick_scan` 并在重放时返回 `deduped: true` 且零重复扣减；外层提交事务 `db.query` 记录离线错拣无跨连接 FK 死锁。
   - `app/warehouse-mobile.tsx`（`PAGE-H23`）按服务端能力动态展示上架移库、盘点扫描/提交、拣货扫码、人工运单登记（严格对齐 `EXTERNAL_DISPATCH_CHANNELS` 4 枚举）与扫描交接面板及对应 PC 交接深链，本地草稿按 `<= 25` 分片同步，固定机位模式继续完全隔离个人收件箱与手持作业。

---

## 3. 五阶段全量宿主机门禁实测结果

| 门禁阶段 | 执行命令与实测输出 | 结论 |
|---|---|---|
| `python-contracts` | `scripts/gate.sh python-contracts`（264 任务 / `check.py` / `contract-check.test.py` `16/16 OK`） | **PASS** |
| `node-checks` | `scripts/gate.sh node-checks`（`tsc --noEmit` 0 错、`check:i18n` `497` 固定键 / `16` SEO 对通过） | **PASS** |
| `database` | 空库 `qcw_gate_w77` 顺序执行 `001`–`082` + `docs/contracts/verify.sql` + 核心不可变触发器校验通过 | **PASS** |
| `build` | `QCW_DEMO=0 npx next build` 生产构建零错误通过 | **PASS** |
| `integration` | `TEST_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" scripts/gate.sh integration` **480/480 PASS**（`0 fail / 0 skipped`, 含 `T76-1`–`T76-5` 与 `T77-1`–`T77-5`） | **PASS** |
