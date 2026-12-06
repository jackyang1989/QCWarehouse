# PKG-9 Wave 66（TASK-225 · E563–E568 · 人工菜鸟寄件、逐箱扫码交接、费用轨迹与退件）独立验证与审计归档

- **任务编号**：`TASK-225`（`E563–E568` · `SHP-02..04` / `UX-W10` / `Z21` / `Z22` / `C04`）
- **基线提交**：`b03f825`（`TASK-229B` 合入 `main`）
- **实施与验证完成时间**：2026-12-06
- **独立只读审查员**：`1a32066c-b28b-48cd-ac98-f88125c6a35b`（两轮审查：`Round-1: 0 P0 / 2 P1 / 4 P2` -> 全量根因整改后 `Round-2: VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`）
- **受保护边界声明**：历史迁移 `001`–`070`、`docs/contracts/*`、冻结权威需求 `01–116`、`adminTabs`/`warehouseTabs` 精确契约及全部 `67` 项 `L04` 生产门禁（维持 `PRODUCTION_NOT_READY`）均保持零篡改；严守“人工菜鸟外部寄件为本期正式模式，不接国内快递自动下单/自动电子面单/自动预约揽收 API”。

---

## 一、Pre-071 隔离备份恢复演练证据

在新增任何 `071` 迁移之前，于隔离源库 `qcw_test`（`001`–`070`）执行完整加密备份与空结构隔离还原核验（禁用外部副作用）：

- **命令**：`SOURCE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" npm run ops:backup-verify`
- **结果**：`all_assertions_passed = true`
  - `git_sha`: `b03f8259f4c38986022051861b89990719f1be4c`
  - `migrations_verified`: `70`
  - `immutable_triggers_verified`: `5`
  - `dump_bytes`: `3922143`
  - `dump_sha256`: `e25ca9d57bb86d6cc6ceb51ded6b47a59f0e340227852af8bc3635f8c2357132`
  - `manifest_sha256`: `050e2812f3bcf6736255ae56dcac2c66c8af93e6a64d7b7de7a035c0c075d734`
  - `corrupt_backup_rejected`: `true`
  - `invalid_constraints`: `0`
  - `rpo_seconds`: `1`
  - `rto_ms`: `2962`（`3s`）

---

## 二、核心交付与不变量说明

1. **严格增量迁移 `packages/db/migrations/071_outbound_manual_handover_tracking_and_returns.sql`**：
   - 新增 `outbound_carton_dispatches`：绑定 `job_id`/`batch_id`/`carton_id`（`UNIQUE`），状态约束与交付不变量要求 `handed_over`/`return_received` 必须同时具备 `shipment_id`、`handed_over_at`、`handed_over_by` 与非空 `carrier_code`/`tracking_norm`；唯一部分索引 `uq_outbound_carton_dispatches_active_waybill` 防同承运商活动运单多箱冲突；触发器 `trg_outbound_carton_dispatches_guard`（`55000`）禁止 `DELETE`、篡改归属主键，以及已交接后回退状态或篡改 `shipment_id`/交接时间/交接人/留证媒体。
   - 新增 `outbound_handover_scan_logs`（只追加 `55000`）：审计记录合法交接、未付拦截、错箱码、错运单、重号、重复交接、冻结拦截、自提拦截、运单纠错、外部取消声明与退件回库事件。
   - 新增 `outbound_shipment_return_receipts`（只追加 `55000`）：记录退件独立退回承运商/单号/`tracking_records`、原仓货位、证据照片、责任方、原因及新开 `return_reintake` 仓储时钟 ID。
2. **保留 `packages/core/logistics.ts` 与技术 §19 快递 100 协议**：
   - 完整保留并复用 `providerCallback`（timing-safe MD5 验签）、`consumeTrackingCallback`、`syncTrackingOnce` / `subscribeTrackingOnce`（电话核验与每单 60 分钟/24 小时 24 次频控）、`refreshTracking`、`tracking`（双语快照与隐私脱敏、`trackOutbound` OpenAPI 严格契约及优先选择非退回主运单）、`submitTrackingTranslation` / `approveTrackingTranslation`（SoD）与 `trackingMonitor`/`tracking_alerts`。
   - 根因修复 `correctStaffTracking`：补齐 `batch_id` 与 `revision_reason` 满足 `005` 所有权约束，按 `org:${org_id}` -> `waybill:${norm}` 加锁，校验仓库作用域与媒体证据，查重 `outbound_carton_dispatches`，并同步更新 `shipments`、`outbound_carton_dispatches` 与 `waybill_corrected` 扫描日志。
3. **人工菜鸟寄件与逐箱扫码物理交接（`packages/core/outbound-handover.ts` & `packages/core/outbound-packing.ts`）**：
   - `MANUAL_DISPATCH_CAPABILITIES` 显式声明仅支持人工外部寄件（`external_auto_order_api: false`、`auto_waybill_api: false`、`auto_pickup_booking_api: false`、`cloud_carrier_print_api: false`）。
   - `getManualCaiNiaoDispatchSheet` 完整保留收件人原始集运识别文字（含 `member_code`、`delivery_note`）、仓库寄件人信息与各封箱纸箱参数，向非成本角色剥离内部 CNY 成本。
   - `registerManualCartonWaybillIsolated` / `previewAndImportBatchWaybills` 校验实时付款/豁免解锁状态、`carrier_code`/`tracking_no` 有效性及唯一性，并严格保证**登记运单与导入面单不生成 `shipments`、不扣减 `warehouse_items` 库存、不停止普通仓储计时**；`cancelExternalCartonBooking` 明确告知未自动取消菜鸟/外部平台订单。
   - `handoverCartonByScanIsolated`：校验真实实付/合法豁免资格（失效则先提交 `'paid' -> 'quoted'` 重锁与 `handover_rejected_unpaid` 日志再抛 `409`）、校验自提通道开关与授权码/取件人、逐箱核对内部箱贴条码 + 箱内实物 + 已登记运单 + 活动运单唯一性 + 交接照片；仅对当前纸箱内实物创建 `shipments` / `shipment_items` / 出库 `tracking_records`，过渡 `custody_state = 'outbound'`、`dispatch_batch_items.released_at`、`disposition_requests = 'completed'` 与停止对应 `storage_custody_clocks`（`dispatched_stopped`）；**仅当全批次再无未放行件时才推进 `dispatch_batches.state = 'completed'`，实现真实多箱部分交接**。
   - `reopenPackForRepackOrAddressChange` 在任一实物/纸箱已交接后拒绝重开（`409`），并在预交接重开作废纸箱时同步释放 `outbound_carton_dispatches` 的运单占位（`'booking_cancelled'`）。
4. **实际承运商成本独立入账与拒收退件回库**：
   - `recordCartonActualShippingCost` 独立写入 `finance_cost_ledger_entries`（`carrier_freight`, `CNY`），前置阻断重复覆盖 `cost_ledger_entry_id`（避免与只追加成本台账失步），绝不修改客户 `receivable_obligations`，对客户端（`/me/outbound-shipments`）与无成本权限员工严格屏蔽 CNY 成本字段。
   - `receiveRejectedShipmentReturn` 强制校验目标货位 `storage_locations.warehouse_id` 授权与所属仓一致（`LOCATION_WAREHOUSE_MISMATCH`），拒绝复用原出库单号（`RETURN_WAYBILL_MUST_BE_INDEPENDENT`），建立独立 `direction = 'carrier_return'` 追踪记录（含分批退回自动作废旧退回代际防 `tracking_one_active_shipment_direction` 冲突），原样恢复原有 `warehouse_items` 至 `stored` + 货位（零重复建档），保留原已停 `dispatched_stopped` 时钟并新开 `return_reintake` 时钟（平台责任自动 `paused_platform`），保留历史应收实付记录并幂等返回一致结构。
5. **接口、国际化与界面**：
   - `packages/core/http.ts` 新增 9 个受权受 CSRF 保护的员工端端点；`packages/core/i18n/messages.ts` 新增 7 个双语错误码（全库 `419` 固定键）；`app/warehouse-packing.tsx` 与 `app/customer-shipments.tsx` 完善人工菜鸟资料复制、逐箱扫码交接、实付运费登记、退件回库与部分交接状态展示（未改 `adminTabs` / `warehouseTabs` 契约）。

---

## 三、独立只读审查与自动化验证证据

1. **两轮独立只读审查（`1a32066c-b28b-48cd-ac98-f88125c6a35b`）**：
   - **Round-1**：`VERDICT: FAIL | 0 P0 / 2 P1 / 4 P2`。
     - `P1-1`：`/waybill` 与 `/handover` 在 `cost_ledger_entry_id` 已存在时传入不同成本会绕过防重导致与不可变成本台账失步 -> 根因前置阻断 `409 DUPLICATE_EXTERNAL_REF` 并修改 `ON CONFLICT` 保留原值，同时将 `/handover` 前置校验全部移至任何 DB 写入之前防部分提交。
     - `P1-2`：`receiveRejectedShipmentReturn` 未校验目标 `location_id` 的 `warehouse_id` 权限及与发运仓一致性 -> 前置锁定 `storage_locations`、校验 `assertWarehouseAccess` 与 `LOCATION_WAREHOUSE_MISMATCH`。
     - `P2-1`：直调 `/staff/tracking/:id/correct` 未同步 `outbound_carton_dispatches` 与校验预交接占位 -> 统一收口 `correctStaffTracking` 加锁、查重、同步及日志。
     - `P2-2`：多件包裹分两次部分退回均传独立退件单号受限于唯一活动索引触发 `23505`，及幂等重放响应键不一致 -> 支持同单复用/新单顺延代际关闭前代 `carrier_return`，统一返回 `received_item_ids` + `return_tracking_no`。
     - `P2-3`：预交接 `reopenPackForRepackOrAddressChange` 作废纸箱未清理 `outbound_carton_dispatches` 运单锁 -> 同步置为 `booking_cancelled`。
     - `P2-4`：`correctOutboundShipmentWaybill` / 批量导入锁序及 `recipient_copy_text` 漏 `member_code` / `delivery_note` -> 统一 `org:${orgId}` 先锁序并补全复制字段。
   - **Round-2**：全部整改与新增回归用例核验后，正式签发 **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。
2. **全套 `scripts/gate.sh` 5 阶段全绿验证**：
   - **python-contracts**：`264 tasks / 67 gates / 16 negative regression tests OK`。
   - **node-checks**：`tsc --noEmit` 0 errors，`check:i18n` `419` fixed keys complete（0 mismatches, 16 SEO routes paired）。
   - **database**：隔离空库 `qcw_gate_w66` 应用 `001`–`071` 全量迁移 + `docs/contracts/verify.sql` + 不可变触发器检查全部通过（演练后已销毁 `qcw_gate_w66`）。
   - **build**：`QCW_DEMO=0 npx next build` Next.js 16.4.5 生产构建成功（构建验证后已清理 `.next` 并执行 `CHECKPOINT`）。
   - **integration**：`TEST_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" ./scripts/gate.sh integration` 全库 **423/423 PASS**（0 fail, 0 skipped, `duration_ms = 231214.84`），含 `tests/pkg9-wave66-outbound-handover-logistics-returns.test.mts`（`T66-1`–`T66-5` `5/5 PASS`）与 `tests/workflow.test.mts`（`77/77 PASS`）。
