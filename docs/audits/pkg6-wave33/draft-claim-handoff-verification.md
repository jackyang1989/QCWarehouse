# PKG-6 Wave 33（TASK-201B · E436–E438）验证与独立审计闭环报告

- **任务编号**：`TASK-201B / PKG-6 · E436–E438`（身份衔接与购物车恢复：匿名估价 → 登录 / 注册 / OAuth → 恢复或合并 / 替换 / 保留独立购物车、冲突与价格/目录变化确认；保留 `locale`）
- **回退基准（Parent Commit）**：`ab249f600988061320b97ad5be98bf5b93498281`
- **增量迁移**：`packages/db/migrations/041_anonymous_draft_claim_and_handoff.sql`（严格只追加；历史 `001`–`040`、`docs/contracts/*` 与 `L04` 全部 67 项正式门禁零改动）
- **当前台账状态**：`待验收`（独立只读 Reviewer 终审 `df80b4d7-fc70-4648-a10a-5188b78059df` 已签发 **`VERDICT: PASS`**）

---

## 1. Pre-041 隔离备份恢复演练与空库结构验证

1. **Pre-`041` 隔离备份恢复演练**（临时隔离库演练后已清理）：
   - `pre041_drill_ok`
   - `migrations_verified=40`
   - `immutable_triggers=3`
   - `corrupt_backup_rejected=true`
   - `dump_bytes=1027835`
   - `dump_sha256=e9ca1e48bc07f14d295574e39b80072c810f7dcdccbe59c015314ed1b9a3d2f4`
   - `manifest_sha256=0acd66439388e4cfef8768d8d2e6d9267c63a81bdb6ceae7940847efb40dd03e`
   - `rto_ms=658`
2. **空库 `001`–`041` 与契约关系用例验证**：
   - 在临时空库 `qcw_t201b_empty` 顺序执行 `packages/db/migrations/001`–`041` 与 `docs/contracts/verify.sql`，验证通过后清理临时库。
   - 实证结果：`EMPTY_DB_VERIFY_OK: migrations=41 claim_immutable_trigger=1`（`anonymous_draft_claims` 唯一约束 `UNIQUE(draft_id)`、跨表租户作用域外键 `fk_anon_drafts_claimed_cart_org` 与不可变触发器 `trg_anonymous_draft_claims_immutable` 均按契约生效）。

---

## 2. 核心工程交付清单

- **数据库层**：
  - `packages/db/migrations/041_anonymous_draft_claim_and_handoff.sql`：为 `anonymous_estimate_drafts` 增量补充 `claimed_cart_id`、`claim_strategy` 与 `fk_anon_drafts_claimed_cart_org`；新建仅追加不可变认领审计表 `anonymous_draft_claims`（`UNIQUE(draft_id)`、组织级复合外键、查询索引及禁止篡改/删除触发器 `trg_anonymous_draft_claims_immutable`）。
- **后端领域层与接口契约**：
  - `packages/core/draft-claim.ts`：实现 `evaluateDraftAgainstLiveCatalog`、`previewAnonymousDraftClaim`、`claimAnonymousEstimateDraft`、`listCustomerDraftClaims`：
    - 复用购物车单一计价内核与 `org_id` 覆写口径，校验联合总量 `max_online_quantity` 上限（超限转 `manual_quote_required`，并与 `indicativeSubtotalCents` / `comparableFixedFee` / `comparableMinTopup` 对齐）；
    - 处理草稿过期确认、现价变化确认、下架/停用模块 `remove_affected`（严禁静默自动替换且切换 `preset: "custom"`）、转人工报价 `manual_quote_handoff`（失败或转交时保留原匿名草稿）、`503 PRICING_UNAVAILABLE`、以及 `TASK-228A` 黄金标杆状态门禁；
    - 通过分布式锁 + `FOR UPDATE` 行锁 + `UNIQUE(draft_id)` 实现多标签页并发认领幂等重放；跨账号认领返回 `403 DRAFT_CLAIMED_BY_OTHER_ACCOUNT`；与既有非空购物车冲突返回 `409 CART_CONFLICT_STRATEGY_REQUIRED`，支持 `merge` / `replace` / `keep_separate` / `claim_new` 与 `qcw_locale` 继承。
  - `packages/core/commerce-cart.ts`：`getActiveCustomerCart` 支持可选 `requestedCartId`；按单件/套数作用域校核 `MODULE_COVERAGE_EXCEEDS_INBOUND`；`repriceCommerceCart` 强制校核合计 `totalPurchasedBase > maxOnlineQty` 上限。
  - `packages/core/portal-routes.ts`：`customerDestination` 拦截内嵌凭证 URL 与敏感查询参数（`/token|secret|price|total|cents|amount|email|phone|golden_?sample_?id|org_?id/i`）。
  - `packages/core/public-estimator.ts`：`ALLOWED_ESTIMATOR_NEXT_PATHS` 纳入 `/cart`；导出 `resolvePresetModules` 并增强 `summarizeDraftSnapshot`；仅在 `getAnonymousEstimateDraft` 内对停用模块做优雅降级（保留 Wave 28 `422` 写校验契约）；`deleteAnonymousEstimateDraft` 清理 `claimed_cart_id`/`claim_strategy`；`buildSafeEstimatorNextPath` 过滤 `golden_?sample_?id|org_?id`。
  - `packages/core/auth.ts`：`completeRegistration` 支持可选 `initialLocale` 持久化 `ui_locale`、`notification_locale` 与 `locale`，保持 `report_locale` 独立解耦。
  - `packages/core/http.ts`：新增 `POST /me/draft-claims/preview`、`POST /me/draft-claims`、`GET /me/draft-claims`；扩展 `GET /cart?cart_id=`；在草稿创建/更新/认领时写入 `qcw_locale`；在登出与已认证演示切换时清理 `qcw_browser`；在 `/auth/:provider/start` 与 `/auth/otp/request` 保留 `2592000` TTL；将 `initialLocale` 传入 `completeRegistration`。
  - `packages/core/i18n/messages.ts`：新增 12 组双语固定错误文案（固定词条总数 `131`）。
- **前端衔接与门户清理**：
  - `app/public-estimator.tsx`：`handleContinueWithDraft` 将草稿令牌持久化至 `localStorage` 并跳转 `/cart?claim_draft=1`。
  - `app/[...page]/page.tsx` 与 `app/account-access.tsx`：支持保留 `locale` 的登录/注册/OAuth 引导，并将 `/cart*` 深链直接回跳目标页面。
  - `app/customer-cart.tsx`：支持 `?cart_id=` 切换、`refreshSeqRef` 竞态保护与状态重置、自动重算定价、草稿认领/冲突/过期/涨跌/下架模块/基准失效交互提示，并过滤空的 `group_benchmark_bindings`。
  - `app/portal.tsx` 与 `app/chrome.tsx`：登出及演示账号切换时清理客户端 `qcw_anon_estimate_v1` 残留令牌。
- **测试套件**：
  - 新增 `tests/pkg6-wave33-draft-claim-handoff.test.mts` 并注册至 `package.json`。

---

## 3. 宿主机全量工程与测试门禁（最终修改后实测）

| 验证项 | 命令 | 结果 |
|---|---|---|
| TypeScript 全量检查 | `npm run check` | `0` 错误，通过 |
| i18n 双语词条与 SEO 对检查 | `npm run check:i18n` | `131` 固定键、`0` 不匹配、`16` 组 SEO 路由成对，通过 |
| 台账 DAG 与门禁校验 | `python3 docs/contracts/check.py` | `264` 任务 / `67` 门禁全检通过 |
| 契约负向与正向回归 | `python3 tests/contract-check.test.py` | `16/16` ok |
| 全量串行集成测试 | `TEST_DATABASE_URL=... npm run test:integration` | **`241/241 PASS`**（`fail 0`, `skipped 0`, `duration_ms 110425.088542`） |
| 生产模式构建 | `rm -rf .next && QCW_DEMO=0 npx next build` | Next.js `16.4.5` 构建通过 |

---

## 4. 独立只读审计轨迹（Audit Trail）

1. **Round 1**：`0298209a-caac-4235-8820-c9a65aba53b2` → `FAIL`（1 P1、2 P2、2 Nits）→ 已逐项定位根因修复。
2. **Round 2**：`441d872d-a730-4999-bdaf-fd8c45ccf5a2` → `FAIL`（0 P0、0 P1、2 P2、3 Nits）→ 已闭环修复。
3. **Round 3**：`d28d3447-a293-429a-9890-e5fb0665c222` → `FAIL`（0 P0、0 P1、1 P2、1 Nit）→ 已闭环修复并重跑全量测试与生产构建。
4. **Final Sign-Off**：`df80b4d7-fc70-4648-a10a-5188b78059df` → **`VERDICT: PASS`**（**0 P0 / 0 P1 / 0 P2 / 0 new Nits**）。
