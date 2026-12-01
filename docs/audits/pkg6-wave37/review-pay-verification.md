# PKG-6 Wave 37 (`TASK-207 · E442–E444`) Verification & Independent Audit Report

- **Task**: `TASK-207` (`E442–E444`: Review & Pay、不可变商业快照、逐组/订单级费用分配、`payment_allocations`、过期释放与重报价、原商户到账与收据路由)
- **Base Commit (`origin/main`)**: `26c5ccf2d72f4dbc17045c11668e52abb8f33f95` (`TASK-207A`)
- **Final Sign-Off Status**: `待验收` (Independent Read-Only Audit **`VERDICT: PASS`**, 0 P0 / 0 P1 / 0 P2)

---

## 1. Deliverables

- **Additive Migration**: `packages/db/migrations/045_review_pay_and_allocations.sql`
  - `commerce_carts.converted_order_id` + `commerce_carts.active_charge_item_id` (plus composite FK `(converted_order_id, org_id) -> orders(id, org_id)` and unique partial index)
  - `orders.commerce_cart_id`, `orders.legal_entity_id`, `orders.merchant_instance_id`, `orders.commercial_snapshot`
  - `charge_items.legal_entity_id`, `charge_items.merchant_instance_id`
  - Append-only `payment_allocations` table with composite FKs to `payments`, `charge_items`, `orders`, `commerce_carts`, `commerce_service_groups(id, org_id)` and trigger `trg_payment_allocations_immutable` (`SQLSTATE '55000'`)
  - Trigger `trg_orders_commercial_snapshot_immutable` (`SQLSTATE '55000'`) locking merchant/entity/commercial snapshot once settled/paid
- **Backend Core**:
  - `packages/core/commerce-checkout.ts`: `executeCartPayment`, `executeRenewCartOrderQuote`, `releaseExpiredCartCheckout`, `settleCommerceCartOnPaymentConfirmed`, `getOrderPaymentContext`, `lockAndVerifyCartBenchmarks`, `validateAndResolveCheckoutTerms`, `computeCommercialFingerprint`, two-phase `NeedsStripeExpirySignal` remote Stripe expiration before re-quote voiding
  - `packages/core/commerce-cart.ts` & `packages/core/commerce-domain.ts`: `assertCartEditableForGroupMutation` across all 6 group mutators (blocking edits/deletions while an unvoided `charge_item` exists on `converted_order_id`), `payment_allocations` FK delete guard, environment-scoped primary merchant selection in `prepareCartCheckout`
  - `packages/core/payments.ts` & `packages/core/payment-merchants.ts`: fail-closed `creds.source === "unavailable"` & `NO_ACTIVE_PRIMARY_MERCHANT` guards, `closeSupersededStripeAttempt`, `inst.provider !== "stripe"` rejection, original-merchant receipt/checkout/webhook settlement calling `settleCommerceCartOnPaymentConfirmed`
  - `packages/core/http.ts`: `POST /cart/:id/pay`, `POST /me/commerce/carts/:id/release-expired`, `GET /orders/:id/payment-context`, `POST /orders/:id/payment/renew-cart-quote` (CSRF + `Idempotency-Key` enforced)
  - `packages/core/i18n/messages.ts`: complete bilingual `en-US`/`zh-CN` checkout/payment error localizations (`176` fixed keys)
- **Frontend UI**:
  - `app/customer-cart.tsx`: live `/me/payment-channels` channel selection, `POST /cart/:id/pay`, explicit `PRICE_CHANGED_RECONFIRM_REQUIRED` & `BENCHMARK_VERSION_CHANGED` refresh
  - `app/customer.tsx`: `/orders/:id/payment-context` frozen commercial snapshot/merchant/report-locales/allocations/receipt viewer + two-step explicit `confirm_price_change` quote renewal
- **Integration Suite**:
  - `tests/pkg6-wave37-review-pay.test.mts` (`T37-1`–`T37-7`, registered in `package.json` `test:integration`)

---

## 2. Database & Migration Drills

### 2.1 Pre-`045` Isolated Backup & Restore Drill
- **Executed**: `DATABASE_URL="$SOURCE_DATABASE_URL" node scripts/migrate.mjs && node scripts/pre-migration-backup-restore.mjs`
- **Results**:
  - `ok`: `true`, `all_assertions_passed`: `true`
  - `git_sha`: `26c5ccf2d72f4dbc17045c11668e52abb8f33f95`
  - `migrations_verified`: `44`, `immutable_triggers_verified`: `5`
  - `dump_bytes`: `3060463`
  - `dump_sha256`: `8d288f42b4cda83665ed74227f44be1cca785886aa974a7715125b48ff9ded28`
  - `manifest_sha256`: `dc87d348ff5ff50e5c36cd6853a6afd0eaba643defe1d6aead78d0264ab292b6`
  - `corrupt_backup_rejected`: `true`, `rpo_seconds`: `1`, `rto_ms`: `3023`

### 2.2 Empty-DB (`001`–`045`) + `verify.sql` + Immutability Triggers
- Created isolated temp DB `qcw_t207_empty`, sequentially applied `001`–`045`, ran `docs/contracts/verify.sql`, verified `trg_payment_allocations_immutable` & `trg_orders_commercial_snapshot_immutable` (`SQLSTATE '55000'`), dropped temp DB -> **`EMPTY_DB_045_PASS`**.

---

## 3. Final Host Verification Gate (Executed After Last Code Edit)

- `npm run check`: **0 errors** (`tsc --noEmit`)
- `npm run check:i18n`: **OK** (`176 fixed keys (en-US/zh-CN complete, 0 placeholder mismatches, 16 SEO routes paired)`)
- `python3 docs/contracts/check.py`: **PASS** (`264 tasks (174 historical + 90 active), E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations`)
- `python3 tests/contract-check.test.py`: **16/16 OK** (`Ran 16 tests in 3.109s`)
- `TEST_DATABASE_URL=...qcw_test npm run test:integration`: **272/272 PASS** (`0 fail`, `0 skipped`, `duration_ms 126989.628959` across all 37 suites, including `tests/pkg6-wave37-review-pay.test.mts` `T37-1`–`T37-7`)
- `rm -rf .next && QCW_DEMO=0 npx next build`: **PASS** (`Next.js 16.4.5 (Turbopack) Compiled successfully in 3.1s`)

---

## 4. Independent Read-Only Audit Trail

| Round | Reviewer Subagent Conversation ID | Verdict | Summary & Disposition |
|---|---|---|---|
| Round 1 | `070cc435-2147-406b-bcc6-a2004e60d55c` | `FAIL (0 P0, 4 P1, 4 P2)` | Identified global-env Stripe fallback, unpaid `cancelled`/`on_hold` false `paid`, PayPal/Stripe concurrency window, `draft` benchmark drift detection, re-quote `converted_order_id` sync, env merchant scoping, `renew-cart-quote` consents/UI confirmation, and i18n/idempotency gaps. All 8 addressed. |
| Round 2 | `49da0c6e-eba6-4cd7-a7ba-13e050a3b47b` | `FAIL (0 P0, 1 P1, 2 P2)` | Verified 7 of 8 prior fixes; flagged `activeCharge`/group deletion FK hazard on `quoted` carts with unvoided charges, `primary === null` vault fallback gap, and 10 missing error i18n codes. Addressed via `assertCartEditableForGroupMutation`, `computeCommercialFingerprint`, `NO_ACTIVE_PRIMARY_MERCHANT`, and 10 new i18n entries. |
| Round 3 | `c492ddff-4709-4b8b-b9b6-b2de249d923e` | `FAIL (0 P0, 1 P1, 1 P2)` | Flagged `addCartFromProductHistory` omitting `assertCartEditableForGroupMutation` when `cart_id` omitted, plus `sampling_plan`/`structure_answers` omission in `computeCommercialFingerprint` and `releaseExpiredCartCheckout` order-state error code precision. Fixed & covered in `T37-7`. |
| Round 4 | `8792438b-3658-4cff-9fa0-7da71e68e7cb` | **`VERDICT: PASS (0 P0, 0 P1, 0 P2)`** | Confirmed clean redlines (`001`–`044`, `docs/contracts/*`, `.env*`, all 67 `L04` formal gates untouched) and verified all fixes & test assertions end-to-end. |
