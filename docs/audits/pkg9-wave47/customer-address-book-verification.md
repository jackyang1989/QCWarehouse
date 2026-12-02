# PKG-9 Wave 47（TASK-222 · E418–E420 · 客户地址簿及历史快照）验证报告

- **任务编号**：`TASK-222` / `PKG-9 Wave 47`（`E418–E420`，承接 `TASK-181`、`TASK-204`、`TASK-177`；下游：`TASK-223` 统一运费引擎、`TASK-224` 拣货合箱打包）
- **基线提交**：`8701bf77f5bba459febae5b336f7210922ab2c43`（`origin/main`，`PKG-7 Wave 46 · TASK-216`）
- **审计结论**：**`VERDICT: PASS`**（Round 1 经 `39fc3314-e18d-466f-8a16-f8f819f3a589` 识别 0 P0 / 3 P1 / 3 P2；全量在根因层修复并重跑全量宿主机门禁后，Round 2 复审由 `c60d43b6-8150-44c4-a901-09266ef1a03f` 正式签发 **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**）

---

## 1. 红线与增量迁移演练验证

1. **Pre-055 隔离备份恢复演练（`qcw_test`）**：
   - `git_sha`: `8701bf77f5bba459febae5b336f7210922ab2c43`
   - `migrations_verified`: `54`（历史迁移 `001`–`054` 零改动）
   - `immutable_triggers_verified`: `5`
   - `dump_bytes`: `1725889`
   - `dump_sha256`: `f518477c9a90a7b8bca985dbc933ceaa40ade3966de6fac64dd98a582c0a6223`
   - `manifest_sha256`: `b45a7a55aed350357c458e01724aab3f4c15d9292edd2d91e57794d6eccdafdb`
   - `corrupt_backup_rejected`: `true`
   - `invalid_constraints`: `0`
   - `rpo_seconds`: `1`
   - `rto_ms`: `5486`
   - `all_assertions_passed`: `true`
2. **空库回归（`qcw_t222_empty`）与数据库约束实证**：
   - 严格顺序执行 `001`–`055`（仅增量追加 [055_customer_address_book_and_snapshots.sql](../../../packages/db/migrations/055_customer_address_book_and_snapshots.sql)）+ `docs/contracts/verify.sql`，全部表、索引、外键与约束一次建库通过（`EMPTY_DB_AND_QCW_TEST_055_PASS files=55`）。
   - 实证数据库约束 `chk_customer_address_book_default_forwarder`（拦截将 `supplier_return` 设为默认集运仓，`SQLSTATE '23514'`）、部分唯一索引 `one_default_forwarder_per_org`（同组织仅允许 1 个活跃默认集运仓），以及只追加触发器 `guard_customer_address_usage_log_immutable`（`SQLSTATE '55000'` 无条件拦截 `UPDATE` 与 `DELETE`）与 `address_snapshots_immutable`。
3. **契约与权限基线守恒**：
   - `packages/db/migrations/001`–`054`、`docs/contracts/*` 与 `.env*` 零修改。
   - [开发排期与任务台账.md](../../开发排期与任务台账.md) L04 全部 67 项正式门禁保持 `PRODUCTION_NOT_READY` 零改动。
   - `staffTabs("admin", ["finance" | "support" | "template_admin" | "reviewer"])` 精确页签列表零改动；传统 OpenAPI `POST /orders/{id}/dispositions` 与 `POST /me/items/{id}/dispositions` 契约完全保持兼容。

---

## 2. 核心工程交付

- **数据库**：[055_customer_address_book_and_snapshots.sql](../../../packages/db/migrations/055_customer_address_book_and_snapshots.sql) —— 新增 `customer_address_book`（支持 `freight_forwarder`/`supplier_return`/`other_domestic`/`international_billing` 多地址、唯一活跃默认集运仓、不可变 `latest_snapshot_id`、`usage_count`/`last_used_at` 与 `status='active'|'archived'`）、`customer_address_usage_log`（只追加不可变引用与员工复制审计台账 + `55000` 触发器），并在 `disposition_requests` / `dispatch_batches` 追加可空快照外键关联。
- **后端引擎与契约**：
  - [regions.ts](../../../packages/core/regions.ts)：强化 `parseChineseAddress`，保留无换行及手机号紧邻会员识别文字（如 `13900139000M7788`）的完整片段；通过 `isLikelyAddressToken` 避免将带省市区/街路门牌词的地址段落误判为收件人姓名；输出 `low_confidence_fields` 与 `warnings`；允许港澳台/境外非标准手工快照（强制 `domestic_deliverable = false`），绝不产生假大陆编码，且响应零独立 `member_code` / `insert_position` 字段。
  - [address-book.ts](../../../packages/core/address-book.ts)：实现 `parseCustomerAddress`（含同组织重复活跃地址检测）、`listCustomerAddresses`（列表严格返回 `phone_masked` 与 `address_summary`）、`getCustomerAddressDetail`（跨客户 `403` 隔离、完整中文寄件预览与历史引用台账）、`createCustomerAddress` / `updateCustomerAddress`（显式拒绝 `member_code`/`insert_position` 传入 `422 MEMBER_CODE_FIELD_RETIRED`；严禁未人工确认保存 pasted 原文 `422 CONFIRMATION_REQUIRED`；每次编辑铸造新 `address_snapshots` 快照，绝不覆盖旧出库/报价快照；支持切换直辖市/清空旧省市级及转切非大陆 `market_scope`）、`setDefaultForwarderAddress` / `archiveCustomerAddress`（归档默认集运仓强制要求选择替补集运仓或显式清空 `409 DEFAULT_ADDRESS_ACTION_REQUIRED`，严禁自动提升卖家退货地址）、`resolveAddressForDispatch`（校验归属、非脱敏电话与国内可派送资格）、`staffCopyAddressSnapshot`（校验 `address.copy_shipping_text` 权限与跨组织 `batch_id` 隔离、`legacyMemberCode` 去重拼接，且 `audit_events` 严禁写入明文收件人/电话/详细地址）以及 `listStaffOrgAddressSnapshots`（基于 RBAC 细粒度授权）。
  - [dispatch.ts](../../../packages/core/dispatch.ts)：扩展 `instruct`、`planBatch`、`readDispatchBatch` 与 `amendDispatchBatch` 对 `address_book_id` / `address_snapshot_id` 的支持；改址未付批次作废未确认报价及未付应收并更新 `address_snapshot_id`；已付未交接批次触发 `payment_refund` 工单（准确记录 `destination_changed: Boolean(nextDestination)`）且保留已付凭证；已交接批次严格拒改（`409 SHIPMENT_ALREADY_HANDED_OVER`）；内联覆盖地址时同步清理过期 `address_snapshot_id`。
  - [authz-contract.ts](../../../packages/core/authz-contract.ts)、[portal-routes.ts](../../../packages/core/portal-routes.ts)、[http.ts](../../../packages/core/http.ts)、[messages.ts](../../../packages/core/i18n/messages.ts)：新增 `address.read_customer` 与 `address.copy_shipping_text` 权限、`customerTabs` 入口 `/addresses`（`PAGE-C26`）、10 个受 CSRF/RBAC/幂等保护的地址簿/处置/员工复制 API 以及双语导航和 7 项错误码（`adminTabs` 零改动）。
- **前端工作台与集成测试**：
  - [customer-addresses.tsx](../../../app/customer-addresses.tsx) & [portal.tsx](../../../app/portal.tsx)：交付 `CustomerAddressBookPage`（`PAGE-C26`），含中文智能粘贴解析、低置信度提示与重名候选点击、基于 `/regions/children` 的省市区联动（原样支持北京市/上海市等直辖市及省直辖县级行政单位无地级市直选区县，切换 `market_scope` 无回弹）、完整中文寄件预览与复制、强制人工确认勾选、默认/安全归档替补弹窗，且界面零独立 `member_code` 输入栏位。
  - [pkg9-wave47-address-book.test.mts](../../../tests/pkg9-wave47-address-book.test.mts)：`T47-1`–`T47-5` 完整覆盖 `ADR-01`、`ADR-02`、`REG04`、`REG05`、`REG12`、`COM01`、`SEC-01` 与 `PAGE-C26` 全部场景及审计整改回归锁。

---

## 3. 独立只读审查与复审闭环记录

1. **Round 1**（`39fc3314-e18d-466f-8a16-f8f819f3a589`）：`VERDICT: FAIL`（0 P0 / 3 P1 / 3 P2）
   - `P1-1`：`updateCustomerAddress` 缺少可空省市区字段支持与切换省份/非大陆时清理低层级逻辑，且前端传 `undefined` 导致继承旧广东/深圳 ID -> 扩展 `updateCustomerAddressSchema` 为 `.nullable().optional()`，精确清理下级与非大陆区域字段，并在 [customer-addresses.tsx](../../../app/customer-addresses.tsx) 编辑提交时显式传 `null`。
   - `P1-2`：`app/customer-addresses.tsx` 将直辖市/省直辖县级返回的子级区县混入 Prefecture 下拉框且无 `prefectureId` 时禁用 County 下拉框 -> 按 `x.level === "prefecture"` 与 `x.level === "county"` 拆分为独立直辖子县通道，支持直辖市粘贴/手选及预览。
   - `P1-3`：`createCustomerAddressSchema` 对 `confirmed` 设 `.default(true)` 且 `updateCustomerAddress` 未校验 `confirmed` -> 移除 `.default(true)`，并在新增/编辑含 `raw_input_text` 或显式 `confirmed: false` 时严阻 `422 CONFIRMATION_REQUIRED`，前端提交前强制勾选确认框。
   - `P2-1`（#4）：[customer-addresses.tsx](../../../app/customer-addresses.tsx) `useEffect` 在 `marketScope` 修改时强制回弹 -> 移除该 `useEffect`，改在 `addressType` `onChange` 中联动默认范围。
   - `P2-2`（#5）：[dispatch.ts](../../../packages/core/dispatch.ts) `amendDispatchBatch` 退款工单误记 `destination_changed: Boolean(input.destination)` 且内联改址保留旧 `address_snapshot_id` -> 修正为 `Boolean(nextDestination)`，并在内联覆盖时清空 `address_book_id`/`address_snapshot_id`。
   - `P2-3`（#6）：`listStaffOrgAddressSnapshots` 残留硬编码 `role()` 阻断自定义 RBAC 授权，且 `staffCopyAddressSnapshot` 未校验 `batch_id` 所属组织 -> 移除冗余 `role()` 并在复制传入 `batch_id` 时校验存在性（`404`）与同组织归属（`403`）。
2. **Round 2（Re-Audit）**（`c60d43b6-8150-44c4-a901-09266ef1a03f`）：全面核验红线与全部 6 项整改及新增回归断言后，正式签发 **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。

---

## 4. 最终宿主机全量门禁结果（末次编辑后执行）

- `npm run check` (`tsc --noEmit`): **0 errors**
- `npm run check:i18n`: **288 fixed keys** (`en-US/zh-CN` complete, 0 placeholder mismatches, 16 SEO routes paired)
- `python3 docs/contracts/check.py`: **PASS** (`264 tasks (174 historical + 90 active), E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations`)
- `python3 tests/contract-check.test.py`: **16/16 OK**
- `QCW_DEMO=0 npx next build`: **PASS** (`Next.js 16.4.5 (Turbopack)`)
- `npm run test:integration`: **321/321 PASS** (`fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 193061.773625`)
