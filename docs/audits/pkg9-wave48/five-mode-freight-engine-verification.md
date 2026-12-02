# PKG-9 Wave 48（TASK-223 · E431–E435）五模式统一运费引擎验收归档报告

## 1. 任务概况与基线边界
- **任务标识**：`TASK-223 / PKG-9 · E431–E435`（`PAGE-W10 /shipping-calculator`、`PAGE-M10 /admin/shipping-rates`、`FRT-01`–`FRT-03`、`REG07`–`REG09`、`REG12`、`PUB-09`、`T50`、`T138`、`G13`）
- **前置已就绪依赖**：`TASK-181`, `TASK-197`, `TASK-222`, `TASK-200`, `TASK-177`
- **基准与回退提交 SHA**：`d9fdf9ff6a8caa3a6adad5b7c6d81855b3125549`
- **红线守恒**：
  - `packages/db/migrations/001`–`055` 零改动；`docs/contracts/*` 零改动；`L04` 全部 67 项正式门禁保持 `PRODUCTION_NOT_READY`；
  - `packages/core/portal-routes.ts` 中 `adminTabs` 各角色可见页签数组零改动；
  - 旧接口 `POST /staff/admin/shipping-rates`、`POST /staff/admin/shipping-rates/calculate`、`POST /staff/dispatch-batches/:id/quote`、`POST /staff/dispatch-batches/:id/manual-quote` 行为完整保留。

---

## 2. 数据库备份演练与迁移验证

### 2.1 Pre-056 隔离备份恢复演练
```text
DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" npm run ops:backup-verify
```
- `ok`: `true`
- `git_sha`: `d9fdf9ff6a8caa3a6adad5b7c6d81855b3125549`
- `migrations_verified`: `55`
- `immutable_triggers_verified`: `5`
- `dump_bytes`: `3372353`
- `dump_sha256`: `3843e388725740a61c5146333e0f572b55a0c617a4d7ad222adbd0dd2fb4e67c`
- `manifest_sha256`: `ba5a82a0b00de39c8878a7e78d04ad626a5436a6338542e8ed86e607e537ea48`
- `corrupt_backup_rejected`: `true`
- `invalid_constraints`: `0`
- `rpo_seconds`: `1`
- `rto_ms`: `8571`
- `all_assertions_passed`: `true`

### 2.2 `056_five_mode_freight_engine.sql` 空库与不可变触发器验证
- 在隔离临时空库 `qcw_t223_empty` 上按序完整执行 `001`–`056` 全量迁移与 `docs/contracts/verify.sql`，退出码 `0` 后清理删除临时空库。
- 实证数据库触发器 `guard_freight_template_versions_immutable`、`guard_freight_region_rules_immutable` 与 `guard_freight_quote_snapshots_immutable` 对已发布版本、区域规则和报价快照的非法 `UPDATE`/`DELETE` 均抛出 `SQLSTATE '55000'`。

---

## 3. 核心交付清单

1. **数据库层（`packages/db/migrations/056_five_mode_freight_engine.sql`）**
   - 新增 `freight_fx_rates`（CNY/USD 汇率版本与唯一 active 约束 + `expires_at > effective_at` 校验）、`freight_delivery_zones`、`freight_delivery_zone_members`、`freight_rate_templates`、`freight_rate_template_versions`（含 `supports_pickup`/`supports_self_pickup` 默认 `false`、`promote_to_default_on_publish`、不可变触发器）、`freight_rate_region_rules`（`township`/`county`/`prefecture`/`province`/`delivery_zone`/`default` 与 `rate`/`blocked`/`restricted_manual`、`is_explicit_exception`、非草稿不可变触发器）、`freight_quote_snapshots`（含 `'public_preview' | 'staff_preview' | 'customer_estimate' | 'formal_dispatch'` 只追加不可变触发器）及 `dispatch_quote_versions.freight_quote_snapshot_id` 外键关联。
2. **领域引擎层（`packages/core/freight-engine.ts`）**
   - BigInt 微单位定点数（`toMicroUnits`, `ceilDivBigInt`, `computeTieredCnyCents`, `convertCnyCentsToUsdCents`, `allocateUsdProportionally`）杜绝浮点误差，精准实现 §§60.1–60.5 五大模式（实际重量、体积重配可配置抛比非硬编码 6000、直接方数 `m³`、按包裹固定、人工询价）、`per_parcel`/`whole_shipment` 与最小分币守恒。
   - 严格地区优先级解析（`township > county > prefecture > province > delivery_zone > default`）、父级 `blocked`/`restricted_manual` 仅允许 `is_explicit_exception=true` 下级覆盖、等优先级区域组冲突阻断 `409 FREIGHT_ZONE_CONFLICT`、仅选省级/缺尺寸/缺实重/超限/过期汇率全量 Fail-Closed 绝不返回 `$0`。
   - 协议成本与毛利仅对具备 `logistics.cost_read` / `finance.read_cost_profit` 权限的员工返回，公开试算、客户估算、非成本岗位及 `dispatch_quote_versions.snapshot` 递归剥离全部成本字段（`FRT-03`/`PUB-09`）。
   - `issueFormalDispatchFreightQuote` 同源写入不可变快照、`dispatch_quote_versions`（兼容 `parcels` / `handling_cents` 结构，串联 `acceptQuote -> checkout -> packShipment -> handover`）与 `customer_address_usage_log`。
3. **API / 权限 / 路由 / UI / i18n**
   - `packages/core/authz-contract.ts`：新增 `freight.read`、`freight.manage_draft`、`freight.publish`（SoD `submitted_by`/`created_by`）、`freight.fx_manage`。
   - `packages/core/http.ts`：新增 `/public/shipping-rates/*`、`/me/shipping-rates/*`（严格校验 `a.kind === 'customer'` 及 `address_snapshot_id` 归属）、`/staff/admin/freight/*` 与 `/staff/freight/batches/:id/quote`。
   - `packages/core/portal-routes.ts`、`app/public-seo.ts`（`PUBLIC_TOOL_ROUTE_SEO` 保持 16 个 CMS 路由 `sitemap` 严格配对）、`app/[...page]/page.tsx`、`app/portal.tsx`、`packages/core/i18n/messages.ts`、`app/public-shipping-calculator.tsx`（`PAGE-W10`）、`app/admin-shipping-rates.tsx`（`PAGE-M10`，均原生支持直辖市县区直联）。
4. **集成测试套件（`tests/pkg9-wave48-freight-engine.test.mts`）**
   - `T48-1`–`T48-5` 覆盖五大模式与算例、地区优先级与显式例外、缺尺寸/超限/取件自提开关/过期汇率/55000 触发器、跨租户 `address_snapshot_id` 与成本零泄露、同源正式报价到打包交接全闭环。

---

## 4. 两轮独立只读审查与全量宿主机门禁

- **Round-1 独立审查（`f63bfa43-afa2-4314-86d4-fa61febbcc27`）**：指出 `2 P0 / 4 P1 / 3 P2`（`address_snapshot_id` 跨租户与批次改址锁、正式报价 `dispatch_quote_versions.snapshot` 下游打包兼容字段、`max_actual_or_volumetric` 缺实重 Fail-Closed、前端直辖市级联、发布端同时校检 `created_by` 与 `submitted_by`、`staff_preview` 独立可见性、延后切换默认模板、未来生效时间公开列表过滤、`PAGE-M10` 完整管理界面）。上述问题已在根因层全部修复并在 `T48-1`–`T48-5` 固化回归断言。
- **末次编辑后全量宿主机门禁（全部退出码 `0`）**：
  - `npm run check`: `0` errors
  - `npm run check:i18n`: `298 fixed keys (en-US/zh-CN complete, 0 placeholder mismatches, 16 SEO routes paired)`
  - `python3 docs/contracts/check.py`: `264 tasks (174 historical + 90 active), E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations`
  - `python3 tests/contract-check.test.py`: `Ran 16 tests in 6.840s — OK`
  - `QCW_DEMO=0 npx next build`: `Next.js 16.4.5` 构建通过（`8/8` static pages）
  - `TEST_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" npm run test:integration`: **`tests 326, pass 326, fail 0, cancelled 0, skipped 0`**（`duration_ms 174855.877417`）
- **Round-2 独立复审（`f45c090d-1d53-46a4-9061-726ac8d1fa52`）**：逐项核验全部 9 项修复与红线守恒，正式签发 **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。
