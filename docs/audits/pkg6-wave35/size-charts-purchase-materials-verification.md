# PKG-6 Wave 35 (`TASK-206 · E439–E441`) 验证报告 — 结构化尺码表规格版本与选填采购参考资料

- **任务编号**：`TASK-206`（`PKG-6 · E439–E441`）
- **前置已核**：`TASK-196`、`TASK-205`、`TASK-206A`、`TASK-177`
- **基线提交（回退锚点）**：`17fa13db0423554a7f41a5c1c5c4a2bc48b3ae95`（`main`）
- **权威依据**：`01-116` 指令 §13（L659–688）、§54（L3282–3292）、`IN-01`、`RUX06`、`R02`

---

## 1. Pre-043 隔离备份恢复演练与空库迁验证明

1. **Pre-043 隔离备份恢复演练**（`scripts/pre-migration-backup-restore.mjs` on `qcw_test`）：
   - `ok: true`
   - `git_sha: 17fa13db0423554a7f41a5c1c5c4a2bc48b3ae95`
   - `migrations_verified: 42`
   - `immutable_triggers_verified: 5`
   - `dump_bytes: 3009516`
   - `dump_sha256: 8be3f8c2669b09f26e4a5816b6fb993ce2ef1b30ef28745ba0003348412d7199`
   - `manifest_sha256: ce2b601f1effe708193e015180d8622f982cc983cf8af097a15f5f614cb93350`
   - `corrupt_backup_rejected: true`
   - `rpo_seconds: 0`, `rto_ms: 3305`
   - `all_assertions_passed: true`

2. **空库 `001`–`043` 顺序迁移、关系约束与不可变触发器实测**（`qcw_t206_empty`，已清理）：
   - 顺序应用 `001`–`043`（历史迁移 `001`–`042` 零改动）并执行 `psql -v ON_ERROR_STOP=1 -f docs/contracts/verify.sql` 全量通过。
   - 实证 PostgreSQL 15+ 列级外键 `ON DELETE SET NULL (service_group_id)` / `(order_id)` / `(active_measurement_spec_version_id)`：删除临时 `commerce_service_groups` 行可安全解绑已确认规格（`service_group_id` 置 `NULL` 且 `org_id` 完整保留），不触发 `23502` 或 `55000`。
   - 实证 `trg_measurement_spec_versions_lock_confirmed`（5 项非法篡改均抛出 SQLSTATE `55000` 拦截）：`DELETE` 已确认/已替代版本、`UPDATE` 修改已确认标题/警告/事实字段、或将历史 `superseded` 版本改回 `draft` 均被拒绝。

---

## 2. 核心交付清单

- **数据库增量迁移**：
  - [043_size_charts_and_optional_purchase_materials.sql](../../packages/db/migrations/043_size_charts_and_optional_purchase_materials.sql)：新增 `measurement_spec_versions`（不可变触发器保护 `confirmed`/`superseded`/`archived` + 列级 `ON DELETE SET NULL`）、`optional_purchase_materials`（关联媒体、纯文字候选与人工确认字段），以及 `commerce_service_groups.active_measurement_spec_version_id` 与默认 `'record_actual_only'` 的 `measurement_spec_mode`。
- **后端领域服务、解析与接口**：
  - [size-chart-parser.ts](../../packages/core/size-chart-parser.ts)：支持 CSV/TSV/Pipe/行内文本矩阵解析（转置与正向行列识别、RFC 引号单元格展开保留未加引号 `21"` 英寸标识、避免英文介词 `"in"` 误报）、`cm`/`inch` 混用拦截、平铺半围 vs 整围数字语义冲突检测、人体参考尺码（`BODY_SIZE_CONFIRMATION_REQUIRED`）提示、低置信度标记，以及采购凭证纯文字候选解析（禁止编造 SKU）。
  - [size-chart-spec.ts](../../packages/core/size-chart-spec.ts)：实现尺码表草稿创建/编辑/人工确认锁定/修订分支（`pg_advisory_xact_lock` 防并发版本号冲突；`history_reuse` 与 `reviseSizeChartSpec` 限 `confirmed`/`superseded`；全模式严格拦截 `MIXED_UNIT_CONFLICT`、`BODY_SIZE_CONFIRMATION_REQUIRED` 与未核对低置信/半整围冲突行；`record_actual_only` 零公差可用），以及 `SAVEPOINT` 隔离的 OCR 辅助提取（OCR 禁用/限流/超额/失败自动降级手工编辑，绝不阻断结账）；选填采购资料挂载与确认标注 `PURCHASE_AMOUNT_NOT_QC_FEE` 且绝不自动新建 `customer_product_history`；仓库端只读聚合含 `receiver` 与检验/复核/管理角色。
  - [media.ts](../../packages/core/media.ts)：扩展 `authorizeMediaRead`，支持同组织协作人与授权仓库人员读取尺码表及 `warehouse_visible = true` 的采购参考附件，跨租户保持 `404`。
  - [commerce-cart.ts](../../packages/core/commerce-cart.ts)、[http.ts](../../packages/core/http.ts)、[messages.ts](../../packages/core/i18n/messages.ts)：在购物车服务组返回只读规格摘要与附件计数；新增 `/me/size-charts*`、`/me/purchase-materials*` 与 `/staff/orders/:id/materials-and-specs` 路由与参数校验；新增 8 项双语错误码映射。
- **前端界面（Customer Portal 第 2 步非必填面板）**：
  - [customer-size-chart-panel.tsx](../../app/customer-size-chart-panel.tsx) & [customer-cart.tsx](../../app/customer-cart.tsx)：实现可折叠“选填：尺码表规格与采购参考资料”面板（静默刷新不卸载组件状态；支持手工录入、表格粘贴、原图并列缩略图预览与 OCR 提取、行内公差/单位/口径编辑与全行展开、三类明确确认复选框默认不预勾、采购备注按附件 ID 独立隔离提交并展示 `PURCHASE_AMOUNT_NOT_QC_FEE` 警告）。
- **自动化回归套件**：
  - [pkg6-wave35-size-charts-purchase-materials.test.mts](../../tests/pkg6-wave35-size-charts-purchase-materials.test.mts)（及 [package.json](../../package.json) 注册）：`T35-1` 至 `T35-7` 覆盖全业务路径及全部独立审查回归（零历史商品档新建、单单位半/整围冲突拦截、无阻断 OCR 降级、模板建议公差人工确认、删除服务组安全解绑、同组织协作人与员工读附件 vs 跨租户拒绝）。

---

## 3. 终版宿主机全量验证结果（末次修改后）

- `npm run check`（`tsc --noEmit`）：**0 errors**
- `npm run check:i18n`：**145 fixed keys**（`en-US`/`zh-CN` complete, 0 placeholder mismatches, 16 SEO routes paired）
- `python3 docs/contracts/check.py`：**PASS**（264 tasks: 174 historical + 90 active, E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations；`docs/contracts/*` 与 `67` 项 `L04` 正式门禁零改动）
- `python3 tests/contract-check.test.py`：**16/16 OK**
- `TEST_DATABASE_URL=... npm run test:integration`：**257/257 PASS**（`fail 0`, `skipped 0`, `cancelled 0`, `duration_ms 112485.256209`，含 Wave 35 全部 8 个用例/子用例全绿与 Round 5 全链路回归）
- `rm -rf .next && QCW_DEMO=0 npx next build`：**Next.js 16.4.5**（Turbopack）生产构建成功

---

## 4. 独立只读审计轨迹

1. **Round 1（`4a1b6806-30cd-40d2-82bb-ca2a19db3e07`）— `VERDICT: FAIL`**：发现 4 项 P1（删除购物车服务组受外键/触发器阻断、仓库及同组织成员读取 `/media/:id` 返回 404、`human_verified` 自动置 `true` 绕过半整围冲突校验、购物车刷新卸载面板且缺行内 `PATCH` 编辑器）与 3 项 P2（`history_reuse`/`revise` 未限制草稿、前端错误码未走 `localizeErrorCode` / 采购输入共享状态 / 未展示价格警告、英文介词 `"in"` 及 CSV 引号误触混用单位）及 6 项 Nits；全部逐项整改。
2. **Round 2（`bb49d566-5137-42ed-8cb2-df40212849cd`）— `VERDICT: FAIL`**：核验所有 P1 全部闭环，仅剩 1 项 P2（`record_actual_only` 模式未拦截 `MIXED_UNIT_CONFLICT`）及 4 项 Nits（>15 行表格折叠切换、`receiver` 角色一致性、未加引号英寸 `21"` 解析及同组织协作人读图实测）；全部逐项修复。
3. **Round 3 终审（`bc5781bb-44db-4959-a66a-baf0024629ed`）— `VERDICT: PASS`**：确认 Round 1 与 Round 2 全部 P1/P2/Nits 均已闭环解决、历史迁移 `001`–`042` 与 `docs/contracts/*` 零改动，静态与契约校验全通过（**0 P0 / 0 P1 / 0 P2 / 0 Nits**）。
