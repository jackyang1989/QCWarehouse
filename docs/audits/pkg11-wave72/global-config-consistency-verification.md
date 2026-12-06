# PKG-11 Wave 72（TASK-235 · E614–E619）全局配置一致性复验（§90 / S12 28域 / PAGE-M11 / AT-79 / T144 / CFG-01 / G07）验收证据

- **任务编号**：`TASK-235`（`PKG-11 Wave 72 · E614–E619`）
- **开发与回退基线**：`7c3f28f114ff3ae08e1abeccdd67f1024916ee57`（`main`）
- **独立只读审计**：`2ca5fe98-a9e6-4e13-b58c-b3402b5f5e7a`（Round-1 识别 1 P0 / 4 P1 / 4 P2 并逐项根因修复后，Round-2 正式签发 **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**）
- **最终状态**：`待验收`（完整 5 阶段 `scripts/gate.sh` 全绿 **455/455 PASS**；历史 `001`–`076`、`docs/contracts/*`、`staffTabs`、`## L04` `PRODUCTION_NOT_READY` 及 `QuotePolicyEditor` 保持零破坏）

---

## 1. Pre-077 隔离备份恢复演练与增量迁移 `077`

在写入 `077` 迁移前于基线 `7c3f28f114ff3ae08e1abeccdd67f1024916ee57` 执行 `SOURCE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" node scripts/pre-migration-backup-restore.mjs`：

| 指标 | 实测结果 |
|---|---|
| `git_sha` | `7c3f28f114ff3ae08e1abeccdd67f1024916ee57` |
| `migrations_verified` | `76` |
| `immutable_triggers_verified` | `5` |
| `dump_bytes` | `4136151` |
| `dump_sha256` | `ae5f8a8535093eb181a88fe20274b3328c1ef09c3ec051eeeb379b2a51c1fc38` |
| `manifest_sha256` | `6c20cc73f5c2d30b628ee5f796ea202fb89f35366b5cb7ed7818df4827a10c60` |
| `corrupt_backup_rejected` | `true` |
| `rpo_seconds` | `1` |
| `rto_ms` | `4159` |
| `all_assertions_passed` | `true` |

增量迁移 [077_global_config_inventory_governance.sql](../../../packages/db/migrations/077_global_config_inventory_governance.sql)：
1. `app_config_versions`：版本化受控配置主表，含 DB 级 `CHECK (NOT requires_sod OR approved_by IS NULL OR approved_by <> authored_by)` 与 `55000` 触发器 `guard_app_config_versions()`，禁止删除历史版本、禁止就地改写已发布/已替代/已回滚记录全部字段，并强制敏感配置发布时具备独立 `approved_by`。
2. `config_consistency_audit_runs`：全量 28 域一致性核验批次只追加日志表，含 `55000` 触发器 `guard_config_consistency_audit_runs()`。
3. `warehouse_addresses`：只追加可选外键列 `region_id REFERENCES regions(id)` 与 `warehouse_id REFERENCES warehouses(id)`，及部分索引 `idx_warehouse_addresses_region_id` / `idx_warehouse_addresses_warehouse_id`。

---

## 2. 核心架构与端到端实现

1. **S12 全量 28 域真实 Config Inventory 盘点与零密钥导出**（[global-config-inventory.ts](../../../packages/core/global-config-inventory.ts)）：
   - 覆盖 `entity_brand`、`warehouse_calendar`、`customer_quotes`、`commercial_pricing`、`inspection_knowledge`、`labor_capacity_sla`、`storage_locations`、`ordinary_storage`、`golden_sample_custody`、`cn_regions_address`、`domestic_logistics`、`dispatch_channels`、`finance_billing`、`reports_evidence`、`notifications_support`、`ai_translation`、`staff_rbac`、`devices_ops`、`payment_channels`、`ocr_providers`、`object_storage`、`i18n_locales`、`public_cms_content`、`printing_labels`、`worker_backups`、`media_evidence_ops`、`support_collab`、`terminology_glossary` 全部 28 域。
   - 全部探针直接读取数据库真实状态（含 `capacity_sla_policy_versions` / `cms_page_versions` `'PUBLISHED'`、`receivable_obligations` / `billing_payment_links` / `reconciliation_scan_runs` / `reconciliation_discrepancies`、`quotes.validity` 严格 Schema 校验、`recovery_runs` + `config_consistency_audit_runs` 真实计数），无硬编码假绿，全部 28 条 `admin_route` 经 `resolvePortalRoute` 验证有效。
   - `exportSanitizedConfigInventory` 严格排除 `integration_secrets`、`ai_provider_secrets`、`storage_instance_secrets` 与 `whatsapp_channel_config.tokens` 等凭证表字段。
2. **安全基线禁关、SoD 审批、乐观锁、缓存代次与安全回滚**（[global-config-inventory.ts](../../../packages/core/global-config-inventory.ts) / [http.ts](../../../packages/core/http.ts)）：
   - 5 项只读安全基线（`IMMUTABLE_SAFETY_BASELINES`）与密钥/环境前缀键写操作统一返回 `403 CONFIG_SAFETY_BASELINE_IMMUTABLE`；未治理键返回 `422 CONFIG_KEY_UNSUPPORTED`。
   - 9 项受治理 `app_config` 键均具备 Zod 校验、`expected_updated_at` `409 VERSION_CONFLICT` 并发守卫与 `config.cache_generation` 单调递增。
   - `requires_sod: true` 敏感键（`site.accepting_orders`、`storage.free_days`、`storage.daily_cents`、`disposal.production_execution_enabled`）无论新增发布或回滚（无内联 `approved_by` 旁路），均只生成 `pending_approval` 待审版本并强制第二位在岗 `super_admin` 经 MFA 通过 `POST /staff/admin/config/:key/versions/:versionId/approve` 核准生效。
   - `saveQuotePolicy`（[quote-policy.ts](../../../packages/core/quote-policy.ts)）、`updateBusinessCalendar` 与 `setDisposalExecutionSwitch`（[operations.ts](../../../packages/core/operations.ts) + MFA）均通过 `recordDirectConfigPublishVersion` 同步写入 `app_config_versions` 并递增 `config.cache_generation`。
3. **跨消费端实时联动与历史保护**：
   - `site.accepting_orders = false` 通过 [orders.ts](../../../packages/core/orders.ts)（`submitOrder`）与 [commerce-checkout.ts](../../../packages/core/commerce-checkout.ts)（`executeCartPayment` 未转单前）阻断新单提交（`503 SITE_NOT_ACCEPTING_ORDERS`），同时保护已提交订单、账单、报告与工单通道可用。
   - `site.maintenance_notice` 实时反射至 [public-website.ts](../../../packages/core/public-website.ts)（`GET /public/contact-config`）与 [reads.ts](../../../packages/core/reads.ts)（`GET /me/desk`）；`studio.light_description` 冻结写入 [report-facts.ts](../../../packages/core/report-facts.ts)（`freezeReportFacts`）。
   - `warehouse_addresses` 可选 `region_id` / `warehouse_id` 在 `setAddress`（[operations.ts](../../../packages/core/operations.ts)）校验激活 `region_dataset_versions` + `regions` / 激活 `warehouses`（`422 INVALID_REGION_REFERENCE`），并在 `/staff/admin/desk`（[reads.ts](../../../packages/core/reads.ts)）透出。
4. **管理端工作台与双语契约**（[app/admin-config-inventory.tsx](../../../app/admin-config-inventory.tsx) / [app/staff.tsx](../../../app/staff.tsx) / [messages.ts](../../../packages/core/i18n/messages.ts)）：
   - `AdminDesk` `/admin/config` 挂载 `{ id: "inventory", label: "28域配置总览与治理", count: 28 }` 选项卡（保留全部既有 `QuotePolicyEditor` 控件与文案），并新增 6 个双语错误码（`474` 固定键全量配对）。

---

## 3. 全量验证与独立审计结论

1. **Wave 72 专项套件 `T72-1`–`T72-5` & Wave 32 Cart（[tests/pkg11-wave72-global-config-consistency.test.mts](../../../tests/pkg11-wave72-global-config-consistency.test.mts)）**：`9/9 PASS`（0 fail, 0 skip）。
2. **Round-2 独立只读审计（`2ca5fe98-a9e6-4e13-b58c-b3402b5f5e7a`）**：**`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。
3. **完整 5 阶段 `scripts/gate.sh`（Round-2 修复后实测）**：
   - `python-contracts`：`264 tasks, E1–E654, 121 pages, 147 cases, 82 AT, 67 gates, 51 ops`, 16 negative regression tests OK (`4.919s`)
   - `node-checks`：`tsc --noEmit` 0 errors，`check:i18n` `474 fixed keys (16 SEO routes paired)`
   - `database`：空库 `qcw_gate_w72` 从 `001`–`077` 顺序迁移 + `docs/contracts/verify.sql` + 核心不可变触发器检查全过
   - `build`：`QCW_DEMO=0 npx next build`（Next.js 16.4.5 Turbopack）0 errors
   - `integration`：独立临时库 `qcw_test-gate-1796597307-62589` 全量 **455/455 PASS**（0 fail, 0 cancelled, 0 skipped）
