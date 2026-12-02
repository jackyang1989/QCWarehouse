# PKG-7 Wave 42（TASK-211 · E454–E459 · 连续收货、外箱查验、无主隔离、拆包批量核身与贴标扫码回读）验证报告

- **任务编号**：`TASK-211` / `PKG-7 Wave 42`（`E454–E459`，承接 `TASK-188`、`TASK-208`、`TASK-216A`）
- **基线提交**：`8923579109405b2feaacc6a24044d11b9acad6af`（`origin/main`，`PKG-2 Wave 41 · TASK-216A`）
- **审计结论**：**`VERDICT: PASS`**（独立只读复审终审由 `51655e51-26b0-4d61-a42e-ed3ebb174a83` 签发，**0 P0 / 0 P1 / 0 P2**）

---

## 1. 红线与增量迁移演练验证

1. **Pre-050 隔离备份恢复演练（`qcw_test`）**：
   - `git_sha`: `8923579109405b2feaacc6a24044d11b9acad6af`
   - `migrations_verified`: `49`（历史迁移 `001`–`049` 零改动）
   - `immutable_triggers_verified`: `5`
   - `dump_bytes`: `3214960`
   - `dump_sha256`: `fc1c23b1be1ecfe58477043d3f79a0b88bfe0dbd34ff767338976c2c728da995`
   - `manifest_sha256`: `84086d81c51514b79a0b8c51514b298c9eedacbbc50038fb6f9dac87a09a074b`
   - `corrupt_backup_rejected`: `true`
   - `invalid_constraints`: `0`
   - `rpo_seconds`: `1`
   - `rto_ms`: `5801`
   - `all_assertions_passed`: `true`
2. **空库回归（`qcw_t211_empty`）与数据库约束实证**：
   - 严格顺序执行 `001`–`050`（仅追加 [050_receiving_unpacking_identification_and_readback.sql](../../../packages/db/migrations/050_receiving_unpacking_identification_and_readback.sql)）+ `docs/contracts/verify.sql`，全部表、索引与约束一次建库通过（`EMPTY_DB_AND_QCW_TEST_050_PASS`）。
   - 实证只追加与不变量触发器 / CHECK 约束：`trg_identification_batches_immutable` 与 `trg_receiving_scan_events_immutable` 均以 `SQLSTATE '55000'` 拦截 `UPDATE`/`DELETE`；`chk_warehouse_items_kind_parent` 校验 `physical_unit`（`parent_item_id IS NULL`）与 `set_component`（`parent_item_id IS NOT NULL`）结构分离；`trg_warehouse_items_service_group_org_guard`（`SQLSTATE '23514'` / `'55000'`）拦截跨客户 `service_group_id` 越权绑定。
3. **契约与权限基线守恒**：
   - `packages/db/migrations/001`–`049`、`docs/contracts/*` 与 `.env*` 零修改。
   - [开发排期与任务台账.md](../../开发排期与任务台账.md) L04 全部 67 项正式门禁保持 `PRODUCTION_NOT_READY` 零改动。
   - `staffTabs("admin", ["finance" | "support" | "template_admin" | "reviewer"])` 精确页签列表零改动；仅在 `warehouseTabs` 挂载 `/wh/receiving`（`PAGE-H15`）与 `/wh/identify`（`PAGE-H16`）。

---

## 2. 核心工程交付

- **数据库**：[050_receiving_unpacking_identification_and_readback.sql](../../../packages/db/migrations/050_receiving_unpacking_identification_and_readback.sql) —— 新增 `receiving_sessions`、`identification_batches`（不可变）、`receiving_scan_events`（只追加）、`receiving_exceptions`，扩展 `packages`（`warehouse_id`、`unpack_status`、`outer_condition`、`declared_parcel_count`、`weight_purpose`、`receiving_session_id`）及 `warehouse_items`（`item_kind`、`component_role`、`commission_state`、`service_group_id`、`identification_batch_id`、`label_readback_*` 等），严分物流实重与质检计费单位。
- **后端核心与兼容层**：
  - [receiving-workbench.ts](../../../packages/core/receiving-workbench.ts)：实现连续收货会话管理、扫码路由（阻断 `TEST-*` 测试条码与无效条码清理上下文、识别包裹 `P...`/实物 `S...`/在途运单、并发重扫去重 `duplicate_waybill`）、外箱四态查验、未知包裹隔离、半拆包与整包清点完成状态分离、物理主件 vs 套装组件计费边界、无外部 SKU 同范围批量核身（自动可选生成热敏打印任务并清理旧回读态）、未委托多收（`uncommissioned_extra`，零计费不入质检队列）与真实错货独立暂扣工单（不连坐冻结同客无关订单）、SKU 级少件防伪门禁（须整包 `contents_mapped` 且订单无在途待拆包/未核身主件）、异常工单解决按 `identification_batch_id` 精确解除 `wrong_item:<batch_id>`，以及无死锁先校验后加锁的贴标扫码回读闭环。
  - [intake.ts](../../../packages/core/intake.ts)、[orders.ts](../../../packages/core/orders.ts)、[label-templates.ts](../../../packages/core/label-templates.ts)、[labels.ts](../../../packages/core/labels.ts)：支持按 `warehouse_id` 作用域选择默认入仓/隔离库位、解绑 `unassignItem` 及重打作废时重置实物回读标记、`orderItemReadiness` 强制 `label_readback_required` 项须已完成物理回读方可转入待检队列、`/staff/labels/verify` 补齐仓库作用域隔离并对齐已核身实物的最新打印贴纸状态检查（保持 `labels.ts` 与 `label-templates.ts` 零循环依赖）。
  - [authz-contract.ts](../../../packages/core/authz-contract.ts)、[reads.ts](../../../packages/core/reads.ts)、[http.ts](../../../packages/core/http.ts)、[messages.ts](../../../packages/core/i18n/messages.ts)：新增 `warehouse.identify` 与 `warehouse.receiving_exception` 动作，扩展仓内包裹/实物读取字段，挂载 11 项 Wave 42 连续收货/拆包/核身/异常/回读接口，补齐 10 项双语错误码。
- **前端界面与集成测试**：
  - [warehouse-receiving.tsx](../../../app/warehouse-receiving.tsx)、[portal-routes.ts](../../../packages/core/portal-routes.ts)、[public-seo.ts](../../../app/public-seo.ts)、[portal.tsx](../../../app/portal.tsx)：交付 `PAGE-H15`（连续收货与外箱查验工作台：按选定仓库过滤工作台与暂存库位、实时展示运单/包裹/实物扫码卡片）及 `PAGE-H16`（三栏拆包清点、批量核身与贴标回读工作台：按包裹所属仓过滤库位、支持勾选 `empty_parcel_confirmed` 空包确认、同范围批量核身、可控下拉同步清除陈旧 `printJobId` 的实物贴标回读与 `WH-02` 异常上报/解决）。
  - [pkg7-wave42-receiving-identification.test.mts](../../../tests/pkg7-wave42-receiving-identification.test.mts)：`T42-1`–`T42-6` 完整验证连续会话与并发重扫拦截、外箱四态与未知件隔离及绑主保留永久码、半拆包与主件/组件计费分离、多订单混装、同范围无图无 SKU 批量核身、未委托多收零建单与错货单批隔离、SKU 少件防伪、打印回读触发订单就绪与作废重打/解绑重置、跨仓 403 隔离及跨客户 `order_id` 拦截与无死锁防退化回归。

---

## 3. 独立只读审查闭环记录

1. **Round 1**（`3fd0cf3c-b51b-4b29-8c4a-7f3902aa91e5`）：`VERDICT: FAIL`（0 P0 / 4 P1 / 1 P2 组）
   - `P1-1`：`batchIdentifyPackageItems` `uncommissioned_extra` 分支补充 `orders WHERE id = $1 AND org_id = $2` 归属校验。
   - `P1-2`：封堵 4 处标签回读门禁绕过（同范围重核身强制清空历史 `label_readback_verified_*`、`unassignItem` 清空回读字段、重打作废旧贴纸时若无其余已回读贴纸同步重置实物待回读、`verifyReceivingReadback` `package_id` 分支须 `identity_state = 'identified'` 并校验最新打印项状态且采用“先无锁校验后加锁更新”消除 `persistBlockedScanAudit` 自死锁、`verifySingleReadback` 补齐仓库作用域校验与已核身实物打印状态门禁）。
   - `P1-3`：`intake.ts` `checkIn` 与 `continuousCheckInParcel` 贯通 `warehouse_id` 并按仓限定默认 `unmatched`/`receiving` 暂存库位（不跨仓误抓 A 仓默认库位）。
   - `P1-4`：`recordReceivingException` 对 `sku_level` + `shortage_confirmed` 强制校验包裹 `unpack_status = 'contents_mapped'`、反查 `order_line_id`/`service_group_id` 所属订单并在订单全包裹拆包未完成时拦截 `409 UNIDENTIFIED_ITEMS_REMAINING`；`resolveReceivingException` 从关联工单读取 `identification_batch_id`，仅精确解除 `object_key = 'wrong_item:' || batch_id` 对应阻塞，避免误放同单其他错货批。
   - `P2-5`：[warehouse-receiving.tsx](../../../app/warehouse-receiving.tsx) 补齐按仓库过滤工作台与库位、切包清空并受控绑定 `printJobId`、展示 `package`/`item` 扫码卡片、`empty_parcel_confirmed` 空包确认勾选项与 `WH-02` 异常上报表单。
2. **Round 2（Re-Audit）**（`51655e51-26b0-4d61-a42e-ed3ebb174a83`）：确认全部 P1-1..4 与 P2 项关闭，发现 1 项前端枚举细节：`VERDICT: FAIL`（0 P0 / 0 P1 / 1 P2）
   - `P2-1`：`WH-02` 异常表单外箱破损选项由 `outer_box_damaged` 修正为后端 `RECEIVING_EXCEPTION_TYPES` 与迁移 `050` CHECK 约束定义的 `damaged_outer`。
3. **Round 2 Follow-Up 终审**（`51655e51-26b0-4d61-a42e-ed3ebb174a83`）：复核确认 `damaged_outer` 修复与全部门禁守恒，正式签发 **`VERDICT: PASS`**（0 P0 / 0 P1 / 0 P2）。

---

## 4. 最终宿主机全量门禁结果（末次编辑后执行）

- `npm run check` (`tsc --noEmit`): **0 errors**
- `npm run check:i18n`: **239 fixed keys** (`en-US/zh-CN` complete, 0 placeholder mismatches, 16 SEO routes paired)
- `python3 docs/contracts/check.py`: **PASS** (`264 tasks (174 historical + 90 active), E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations`)
- `python3 tests/contract-check.test.py`: **16/16 OK**
- `npm run test:integration`: **295/295 PASS** (`fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 150907.473041`)
- `QCW_DEMO=0 npx next build`: **PASS** (`Next.js 16.4.5 (Turbopack)`)
