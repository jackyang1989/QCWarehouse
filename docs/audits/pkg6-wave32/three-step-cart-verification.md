# PKG-6 Wave 32 (`TASK-205`) — Customer 3-Step Catalog Cart, 228A Benchmark Gate & Product History Verification

- **Task**: `TASK-205 / PKG-6 · E426–E430`（客户三步购物车及商品历史：`PAGE-C04 /orders/new`、`PAGE-C24 /cart`、`PAGE-C29 /product-history`）
- **Pre-Wave Baseline Commit**: `390d5fd` (`390d5fd621975fd71e4f9db4f71b3dfb5e14f65a`)
- **Migration**: [`040_commerce_cart_and_benchmark_contract.sql`](../../../packages/db/migrations/040_commerce_cart_and_benchmark_contract.sql)（仅增量追加，完整保留 `001`–`039`）
- **Final Audit Verdict**: **`VERDICT: PASS`**（独立只读终审 `ad61f591-9d43-4d53-b894-6d745b4469fe` · 0 P0 / 0 P1 / 0 P2）

---

## 1. Pre-040 Isolated Backup/Restore Drill & Empty DB Verification

- **Pre-040 隔离备份恢复演练 (`qcw_t205_pre` → `pg_dump` → `qcw_t205_restore`)**:
  - `migrations_verified`: `39`（`001`–`039`）
  - `immutable_triggers_verified`: `5`
  - `users_reconciled`: `6`
  - `dump_bytes`: `839499`
  - `dump_sha256`: `6341694d0e840e4ccdb87da099578c6fe3f0106ffef5493109c556f1778de3ff`
  - `manifest_sha256`: `f7fe746d85b57d427186f16e1da739dc324302a8b852791749b9a60f70e333b1`
  - `corrupt_backup_rejected`: `true`
  - `rpo_seconds`: `0` / `rto_ms`: `714`
- **空库全迁移与关系用例 (`qcw_t205_empty`)**:
  - `node --import tsx scripts/migrate.mjs` + `psql -v ON_ERROR_STOP=1 -f docs/contracts/verify.sql`: **`EMPTY_DB_VERIFY_OK: migrations=40`**

---

## 2. Delivered Architecture & Gate Coverage

| Artifact | Purpose & Verified Invariants |
|---|---|
| [`040_commerce_cart_and_benchmark_contract.sql`](../../../packages/db/migrations/040_commerce_cart_and_benchmark_contract.sql) | 扩展 `reference_samples` 支持完整 `228A` 合约字段；`commerce_carts.acknowledgements`；`commerce_service_groups` 快捷预设/授权/锁定基准版本/人工报价标记；`customer_product_history` 授权照片/报告/基准关联及防自动合并唯一索引 |
| [`packages/core/commerce-cart.ts`](../../../packages/core/commerce-cart.ts) | 单一权威门禁 `validateServiceGroupEligibility`（Gates 1–5：活跃类目与公售商品类型、已发布模板与未撤回能力、已发布模块+能力+测量模板、`228A` `assertBenchmarkCallableForMatching`、`T05` 横向对比尺码差异确认、统一价格引擎）；严格只读 `GET /cart`、目录投影 `getCustomerCommerceCatalog`、228A 可调用基准列表、批量模块预览/复制、整单一次性固定费与最低消费差额 `repriceCommerceCart`、`POST /cart/from-history`、`POST /cart/checkout` |
| [`packages/core/commerce-domain.ts`](../../../packages/core/commerce-domain.ts) | 统一委托 `validateServiceGroupEligibility` 与可编辑状态守卫；强化 `precipitateCustomerProductHistory` 拦截 `draft`/`awaiting_payment`/`cancelled` 未核实订单（`ORDER_NOT_VERIFIED_FOR_HISTORY`）及跨租户报告/媒体/基准越权 |
| [`packages/core/http.ts`](../../../packages/core/http.ts) | 新增 `/me/commerce/catalog`、`/me/commerce/golden-samples`、`/me/commerce/carts`、`/cart`、`PATCH/DELETE/duplicate` 服务组、`/apply-modules-batch`、`/reprice`、`/cart/from-history`、`/cart/checkout`（全部写路由强制 CSRF + Idempotency-Key + Zod） |
| [`app/customer-cart.tsx`](../../../app/customer-cart.tsx), [`app/customer-product-history.tsx`](../../../app/customer-product-history.tsx), [`app/portal.tsx`](../../../app/portal.tsx), [`app/chrome.tsx`](../../../app/chrome.tsx), [`app/styles.css`](../../../app/styles.css), [`packages/core/portal-routes.ts`](../../../packages/core/portal-routes.ts), [`packages/core/i18n/messages.ts`](../../../packages/core/i18n/messages.ts) | 双语 `PAGE-C24 /cart` 与 `PAGE-C04 /orders/new` 三步目录购物车（桌面右侧固定商业摘要+手机抽屉，无强制建档/SKU/采购单，50件单行，报告语言解耦，运费明示后续计费而非 `$0`，保留 `?draft=/offer=/legacy=1` 兼容入口）；`PAGE-C29 /product-history` 列表、别名、显式拆分与现价复购 |
| [`tests/pkg6-wave32-three-step-cart.test.mts`](../../../tests/pkg6-wave32-three-step-cart.test.mts), [`tests/pkg6-wave31-commerce-domain.test.mts`](../../../tests/pkg6-wave31-commerce-domain.test.mts) | 4 组完整场景覆盖 `TASK-205` / `TASK-228A` 7 态矩阵 / `T02` / `T03` / `T05` / `T57`（影子箱包零代码变更上线）/ `AT-01` / `AT-15` / `AT-22` / `G01` / `G14` / `PAGE-C29` |

---

## 3. Full Verification Matrix (Post Final Edit)

| Check Command | Result |
|---|---|
| `npm run check` (`tsc --noEmit`) | **PASS** (0 errors) |
| `npm run check:i18n` | **PASS** (`119` fixed keys complete, `0` mismatches, `16` paired SEO routes) |
| `python3 docs/contracts/check.py` | **PASS** (`264` tasks, `E1–E654`, `121` pages, `67` formal gates untouched) |
| `python3 tests/contract-check.test.py` | **PASS** (`16/16 ok`) |
| `export TEST_DATABASE_URL="postgres://${PGUSER:-$(whoami)}@127.0.0.1:5432/qcw_test" && npm run test:integration` | **PASS** (**237/237 PASS**, 0 fail, 0 skipped across 32 suites incl. Wave 31 `3/3`, Wave 32 `4/4`, `workflow.test.mts`, `round5-payments-ocr.test.mts` 13 PaddleOCR subtests) |
| `QCW_DEMO=0 npx next build` | **PASS** (Next.js 16.4.5 clean build) |

---

## 4. Independent Adversarial Audit Loop

1. **Round 1 (`f1cc0347-db24-4cdb-88f2-81fe02e8c6d4`)**: `VERDICT: FAIL`（3 P1 + 3 P2 + 2 Nits）：`GET /me/commerce/golden-samples` 缺省 `category_slug` 跳过能力校验、`mapReferenceSampleToContract` 未让遗留 `released/expired` 覆盖 `benchmark_state`、`pricing_quote_id` 作用域缺项且 `PATCH` 未清旧值、`reprice`/`freeze` 未校验可编辑状态、`source_report_version_id` 缺归属校验、UI 未 repricing 前显示误导文案与缩小数量未截断已选覆盖数。→ 已全部修复。
2. **Round 2 (`4ed59ba8-226f-4952-9ddf-2db5be24d697`)**: `VERDICT: FAIL`（0 P0 / 0 P1 / 2 P2 + 1 Nit）：`applyCartModulesBatch` 与 `repriceCommerceCart` 重算后未清 `pricing_quote_id = NULL`、`percentage` 正式报价覆盖数校验兼容与 Step 2 header 文案。→ 已全部修复并补充回归用例。
3. **Final Re-Audit (`ad61f591-9d43-4d53-b894-6d745b4469fe`)**: **`VERDICT: PASS`**（0 P0 / 0 P1 / 0 P2）。
