# PKG-6 Wave 38（TASK-208 · E445–E447）全栈交付与验证报告

**任务编号：** `TASK-208`（PKG-6 · `E445–E447`：`PAGE-C25` 付款后 Send Your Items 寄样、组短码、多包裹补绑、在途历史地址快照保护、无委托提前到仓包裹后绑、同类多委托开箱照人工消歧与报告前受控异常退出）  
**代码基线：** `01a99cca2c2cae480b1e3c2a86354c5a51e6d154`（`origin/main`）  
**目标迁移版本：** `046_send_items_and_parcel_attribution.sql`（严格只追加，`001`–`045` 与 `docs/contracts/*` 零改动）

---

## 1. 交付物清单

| 维度 | 文件路径 | 核心能力 |
|---|---|---|
| 数据库增量迁移 | [046_send_items_and_parcel_attribution.sql](file:///Users/jianouyang/Project/qcwarehouse/packages/db/migrations/046_send_items_and_parcel_attribution.sql) | 新增 `commerce_service_groups.group_short_code`（不可变触发器 `trg_csg_short_code_immutable`）、`order_send_items_configs`（收货仓址冻结快照触发器 `trg_order_send_items_addr_snapshot_immutable`）、`parcel_group_bindings`、`parcel_attribution_requests`（已决不可变触发器 `trg_parcel_attribution_resolved_immutable`）及 `pre_report_exit_requests` |
| 核心领域服务 | [send-items.ts](file:///Users/jianouyang/Project/qcwarehouse/packages/core/send-items.ts) | 付款前后解锁边界、组短码幂等分配、零 OCR 批量运单登记、零订单包裹后关联（T63）、签收拆包前改绑 / 拆包后锁定、在途历史仓址快照保护（T59）、同类多委托开箱照拆单消歧（RUX03/R04）、无主包裹防抢领冲突守卫（含无承运商包裹跨账号互斥）与报告前受控异常退出审批（R07） |
| 结算钩子与上下文 | [commerce-checkout.ts](file:///Users/jianouyang/Project/qcwarehouse/packages/core/commerce-checkout.ts) / [logistics.ts](file:///Users/jianouyang/Project/qcwarehouse/packages/core/logistics.ts) | 订单真实 `paid_at` 结算自动回填 `optional_purchase_materials.order_id` 并初始化 Send Your Items（兼容 `on_hold` 暂扣与迟付订单）；`GET /me/parcels/:id/context` 透传历史仓址快照标记、绑定短码与待处理多委托确认请求 |
| HTTP / 路由 / i18n | [http.ts](file:///Users/jianouyang/Project/qcwarehouse/packages/core/http.ts) / [portal-routes.ts](file:///Users/jianouyang/Project/qcwarehouse/packages/core/portal-routes.ts) / [messages.ts](file:///Users/jianouyang/Project/qcwarehouse/packages/core/i18n/messages.ts) | 挂载 11 个 Send Your Items 与归属确认端点、`send-items` 订单页签路由与 19 组双语错误提示 |
| 客户门户前端 | [customer-send-items.tsx](file:///Users/jianouyang/Project/qcwarehouse/app/customer-send-items.tsx) / [customer.tsx](file:///Users/jianouyang/Project/qcwarehouse/app/customer.tsx) / [customer-cart.tsx](file:///Users/jianouyang/Project/qcwarehouse/app/customer-cart.tsx) | `PAGE-C25` 全流程交互面板、支付门禁导流、中英一键复制供应商寄件话术、零重复上传复用既有 Step 2 采购凭证、多运单与待确认照片拆单操作、`TrackView` 历史地址与短码透出及支付成功直达 CTA |
| 集成测试 | [pkg6-wave38-send-items.test.mts](file:///Users/jianouyang/Project/qcwarehouse/tests/pkg6-wave38-send-items.test.mts) / [package.json](file:///Users/jianouyang/Project/qcwarehouse/package.json) | 覆盖 `T38-1` 至 `T38-5` 全链路闭环及审核加固边界，并纳入 `test:integration` 默认序列 |

---

## 2. 数据库与迁移演练证据

1. **Pre-046 隔离备份恢复演练（`qcw_test`）：**
   - 命令：`export SOURCE_DATABASE_URL="postgres://${PGUSER:-$(whoami)}@127.0.0.1:5432/qcw_test" && DATABASE_URL="$SOURCE_DATABASE_URL" node scripts/migrate.mjs && node scripts/pre-migration-backup-restore.mjs`
   - 关键指标：`ok=true`、`git_sha=01a99cca2c2cae480b1e3c2a86354c5a51e6d154`、`migrations_verified=45`、`immutable_triggers_verified=5`、`dump_bytes=3080848`、`dump_sha256=57b9e0087ee6249283cd45f7935c5b7fee9b1fac739ca5028db4ccf631a2dc34`、`manifest_sha256=20aa453934c606dcd4fcbb5ee05549bbb4f16e61b0c63885a4125e3ddb54a090`、`corrupt_backup_rejected=true`、`rpo_seconds=1`、`rto_ms=8953`、`all_assertions_passed=true`。
2. **空库 `001`–`046` 与关系用例及不可变触发器实证：**
   - 临时空库 `qcw_t208_empty` 顺序执行 `001`–`046` 与 `docs/contracts/verify.sql`，实测 `SQLSTATE '55000'` 触发器阻断非法变更（`trg_csg_short_code_immutable`、`trg_order_send_items_addr_snapshot_immutable`、`trg_parcel_attribution_resolved_immutable`）输出 `EMPTY_DB_046_PASS` 后清理临时库。

---

## 3. 宿主机最终门禁实测结果（全部修复定稿后复跑）

- **`npm run check` (`tsc --noEmit`)**：**0 errors**
- **`npm run check:i18n`**：**196 fixed keys**（`en-US`/`zh-CN` 完备，0 占位符错配，16 组 SEO 路由成对通过）
- **`python3 docs/contracts/check.py`**：通过（264 tasks: 174 historical + 90 active, E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations）
- **`python3 tests/contract-check.test.py`**：**16/16 OK**（3.658s）
- **`npm run test:integration`**（含 `tests/pkg6-wave38-send-items.test.mts` `T38-1`–`T38-5`、`tests/workflow.test.mts`、`tests/admin-workbench.test.mts`、`tests/round5-payments-ocr.test.mts` 等全部 38 个套件）：**277/277 PASS，0 fail，0 skipped，0 cancelled**（163138.97ms）
- **`rm -rf .next && QCW_DEMO=0 npx next build`**：Next.js 16.4.5 (Turbopack) 编译及 8/8 静态页面与全量路由构建通过（0 报错）

---

## 4. 独立只读审计记录

1. **第 1 轮独立只读审计**（`12771f30-e314-4b3f-9951-bbbb4ac91654`）：
   - 确认 0 P0 且零红线漂移，指出 3 个 P1（订单级包裹改绑传 `"null"` UUID 及绑定属性读写分层错位；`TrackView` 历史地址字段读取 `contact_name`/`contact_phone` 兼容；`customer-send-items.tsx` 对 `package_state`/`received_quantity`/`snapshot_at`/`completed` 字段名对齐）与 2 个 P2（归属目标去重与嵌套 `destination.strict()` 与锁序优化；无承运商待领包裹跨组织互斥）。
   - 已在原代码与新增断言中一次性根治并重跑上述完整宿主机门禁全部通过（277/277 PASS）。
2. **第 2 轮独立只读复审**（`5b8676f1-5693-4511-91a9-15b53af31f62`）：
   - 逐项复核第 1 轮全部 5 项整改、红线状态与全栈差异：**0 P0 / 0 P1 / 0 P2，`VERDICT: PASS`**。
