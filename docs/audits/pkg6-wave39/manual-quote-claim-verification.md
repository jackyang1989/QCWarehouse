# PKG-6 Wave 39（TASK-202B · E448–E450 · 结构化人工报价安全认领、幂等转单、原商户支付与寄样闭环）验证报告

- **任务编号**：`TASK-202B` / `PKG-6 Wave 39`（`E448–E450`，覆盖 `PUB-11` / `PUB-12` 前段人工报价安全认领→正式建单→原商户支付→`Send Your Items`）
- **基线提交**：`d5b78b489602ddeafe395ddb85b451675eca9e72`（`origin/main`，PKG-6 Wave 38 `TASK-208`）
- **审计结论**：**`VERDICT: PASS`**（三轮独立只读复审终审由 `5d241951-a268-4e35-b225-433a790f1c5c` 签发，**0 P0 / 0 P1 / 0 P2**）

---

## 1. 红线与增量迁移演练验证

1. **Pre-047 隔离备份恢复演练（`qcw_test`）**：
   - `git_sha`: `d5b78b489602ddeafe395ddb85b451675eca9e72`
   - `migrations_verified`: `46`（历史迁移 `001`–`046` 零改动）
   - `immutable_triggers_verified`: `5`
   - `dump_bytes`: `3115065`
   - `dump_sha256`: `0096aa0d21a9a58bf28f283d2cc6b86cda7d172c444b5e2a7e22ebf319933b60`
   - `manifest_sha256`: `cfcf1ee5878459f14221916959be6ecb13ff5dc8c6c6dc3f3a0e00b3687ba3b5`
   - `corrupt_backup_rejected`: `true`
   - `rpo_seconds`: `1`
   - `rto_ms`: `4682`
   - `all_assertions_passed`: `true`
2. **空库回归（`qcw_t202b_empty`，验证后清理）**：
   - 严格顺序执行 `001`–`047`（仅追加 `packages/db/migrations/047_manual_quote_claim_and_conversion.sql`）+ `docs/contracts/verify.sql`，实测 `trg_smq_claims_immutable` 拦截已核销认领记录的非法 `UPDATE`/`DELETE`（`EMPTY_DB_047_PASS`）。
3. **契约与权限基线守恒**：
   - `packages/db/migrations/001`–`046`、`docs/contracts/*`（含 `core.openapi.yaml` 严格 DTO）与 `.env*` 零修改。
   - `docs/开发排期与任务台账.md` L04 全部 67 项正式门禁保持 `PRODUCTION_NOT_READY` 零改动。
   - Wave 30 公开报价详情接口 `GET /public/manual-quotes/:token` 与 `app/public-manual-quote.tsx` 保持严格只读零副作用（`can_claim_into_order: false`、`is_formal_order: false`、`payment_required_now: false`，不泄露 `internal_cost_note` 或明文邮箱，且 `/login?next=` 重定向使用 `quote=` 而非原始 `token=` 以满足 `customerDestination` 正则保护）。

---

## 2. 核心工程交付

- **数据库**：[047_manual_quote_claim_and_conversion.sql](../../../packages/db/migrations/047_manual_quote_claim_and_conversion.sql) —— `structured_manual_quote_claims`、`trg_smq_claims_immutable`、扩展 `structured_manual_quotes` / `orders` 溯源列及部分唯一索引 `idx_orders_smq_unique`。
- **后端领域与路由**：
  - [manual-quote-claims.ts](../../../packages/core/manual-quote-claims.ts)：身份验证邮箱绑定校验（强制 `user_emails.verified_at IS NOT NULL`，拦截跨账号 token 劫持与未验证邮箱篡改）、`org`→`manual_quote` 锁序幂等转单、`expected_version` 校验、`existing_cart_choice` 明确处置、冻结商业快照与 `payment_allocations` 生成、未支付拒绝与取消重建衔接。
  - [commerce-cart.ts](../../../packages/core/commerce-cart.ts)、[commerce-checkout.ts](../../../packages/core/commerce-checkout.ts)、[commerce-domain.ts](../../../packages/core/commerce-domain.ts)、[draft-claim.ts](../../../packages/core/draft-claim.ts)、[operations.ts](../../../packages/core/operations.ts)、[inquiries-manual-quotes.ts](../../../packages/core/inquiries-manual-quotes.ts)：人工报价 `commerce_carts`（`source_manual_quote_id IS NOT NULL`）在全部标准购物车、匿名草稿认领与续价入口的完全隔离（`404`/`409 MANUAL_QUOTE_CART_IMMUTABLE` / `MANUAL_QUOTE_RENEWAL_REQUIRED`）、真实付款回调后 `claims` 与 `inquiry_requests` 原子核销并自动解锁 `Send Your Items`、未支付订单取消后同步将人工报价购物车置为 `abandoned` 并恢复咨询 `assigned` 状态供重报价，以及 `PAGE-M49` 溯源透出。
  - [http.ts](../../../packages/core/http.ts)、[portal-routes.ts](../../../packages/core/portal-routes.ts)、[messages.ts](../../../packages/core/i18n/messages.ts)：挂载 `/me/manual-quotes*` 客户接口、`/quotes` / `/quotes/claim` 门户路由及 10 项 Wave 39 双语错误码。
- **前端界面与测试**：
  - [customer-manual-quotes.tsx](../../../app/customer-manual-quotes.tsx)、[public-manual-quote.tsx](../../../app/public-manual-quote.tsx)、[admin-inquiries.tsx](../../../app/admin-inquiries.tsx)、[customer.tsx](../../../app/customer.tsx)、[portal.tsx](../../../app/portal.tsx)：交付 `PAGE-C08` 人工报价认领与付款启动工作台、登录安全回跳、已过期人工报价订单向 `/quotes` 重报导流、可用支付渠道自适应切换与 `PAGE-M49` 订单追踪。
  - [pkg6-wave39-manual-quote-claim.test.mts](../../../tests/pkg6-wave39-manual-quote-claim.test.mts)：`T39-1`–`T39-4` 覆盖 `PUB-11` 全链到账与 `Send Your Items` 解锁、`PUB-12` 拒绝/撤回/过期/旧版本/取消重报、跨账号与未验证邮箱拦截、标准购物车与匿名草稿认领全部隔离断言及双语 i18n。

---

## 3. 独立只读审查闭环记录

1. **Round 1**（`2e9fbf8a-34df-44da-b2ac-836009e5e18a`）：`VERDICT: FAIL`（0 P0 / 2 P1 / 1 P2）
   - `P1-1`：标准购物车 `/cart`、`/cart/:id/pay`、`release-expired`、`renew-cart-quote`、`assertCartEditableForGroupMutation`、`cancelOrder` 与 `OrderView` 续价入口须与人工报价购物车隔离。
   - `P1-2`：`executeAcceptManualQuote` 锁序应先锁 `org:${orgId}` 与 `manual_quote:${quoteId}` 再 `FOR UPDATE OF q, ir`。
   - `P2-1`：`customer-manual-quotes.tsx` 应读取 `ch.label` 并同步默认可用支付渠道。
2. **Round 2**（`7e78f025-58fc-4e32-b258-c28f7ab3832e`）：确认 Round-1 全数修复且红线零破环，`VERDICT: FAIL`（0 P0 / 1 P1 / 1 P2）
   - `P1-1R`：补齐剩余 6 处标准购物车与匿名草稿认领接口（`GET /me/commerce/carts`、`GET /cart?cart_id=`、`PATCH /me/commerce/carts/:id`、`POST /me/commerce/carts/:id/reprice`、`POST /cart/checkout`、`POST /me/commerce/carts/:id/freeze-receivable-link`、`draft-claim.ts`）对 `source_manual_quote_id IS NULL` 的严格隔离及回归测试。
   - `P2-1R`：`declineMyManualQuote` 统一加锁顺序及 `manual-quote-claims.ts` 过滤保护。
3. **Round 3**（`5d241951-a268-4e35-b225-433a790f1c5c`）：逐项核对全量 diff、全部 `P1-1R`/`P2-1R` 整改与回归断言，签发 **`VERDICT: PASS`**（0 P0 / 0 P1 / 0 P2）。

---

## 4. 最终宿主机全量门禁结果（末次编辑后执行）

- `npm run check` (`tsc --noEmit`): **0 errors**
- `npm run check:i18n`: **206 fixed keys** (`en-US/zh-CN` complete, 0 placeholder mismatches, 16 SEO routes paired)
- `python3 docs/contracts/check.py`: **264 tasks** (`174 historical + 90 active`), `E1–E654`, `121 pages`, `147 implementation cases`, `82 AT groups`, `67 production gates`, `51 transaction operations`
- `python3 tests/contract-check.test.py`: **16/16 OK**
- `npm run test:integration`: **281/281 PASS**, `fail 0`, `skipped 0` (`129091.63ms`)
- `QCW_DEMO=0 npx next build`: **Compiled successfully** (`Next.js 16.4.5`)
