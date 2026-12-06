# PKG-10 Wave 67 Verification Dossier — `TASK-226`（完整结案与异常重开 · `E569–E573` · `C01–C09`）

- **Task**: `TASK-226` (`PKG-10 · Wave 67`)
- **Scope**: `E569–E573`, `C01–C09`, `01–116` §91.4–91.7
- **Baseline Head Before Commit**: `400554d` (`400554d828e1ebe46c716f8bdf6fefe9d62cf79b`)
- **Status**: `待验收` (Code Complete + Independent Read-Only Audit Round-2 `VERDICT: PASS | 0 P0 / 0 P1 / 0 P2` + Full 5-Stage `scripts/gate.sh` 428/428 PASS)

---

## 1. Pre-072 Isolated Backup & Restore Drill

- **Command**:
  `DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" npm run db:migrate && SOURCE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" npm run ops:backup-verify`
- **Results**:
  - `all_assertions_passed`: `true`
  - `git_sha`: `400554d828e1ebe46c716f8bdf6fefe9d62cf79b`
  - `migrations_verified`: `71`
  - `immutable_triggers_verified`: `5`
  - `dump_bytes`: `2219279`
  - `dump_sha256`: `097d5e5f35f1f1b9c8f9b4b58112f0d2b20f30779d733e83de2ca492310333f7`
  - `manifest_sha256`: `037145edc4ac426fcbcdf05ef992f2c87f4837ac83639f88232ea90d31fb91de`
  - `corrupt_backup_rejected`: `true`
  - `rpo_seconds`: `1`
  - `rto_ms`: `4234`

---

## 2. Implementation Summary

### Database Migration (`072`)
- Created `packages/db/migrations/072_order_six_dimension_closure_and_reopen.sql` (strictly additive; `001`–`071` untouched):
  - `scope_revisions`: added nullable `declined_at`, `declined_by`, `decline_reason` and partial index `idx_scope_revisions_open_order`.
  - `order_closure_policies`: seeded `'ORDER-CLOSURE-DEFAULT'` with `allow_hard_gate_bypass = false CHECK (allow_hard_gate_bypass = false)`.
  - `order_closure_records`: append-only closure snapshots (`closure_mode IN ('normal_complete', 'legal_cancelled', 'partial_completed', 'reclosed_after_event')`) protected by `trg_order_closure_records_append_only` (`55000`).
  - `order_post_closure_events`: controlled reopen/after-sales log with partial unique index `uq_order_post_closure_events_active_source` and immutability trigger `trg_order_post_closure_events_guard` (`55000`, locking identity, source, `original_closed_at`, and post-resolution `status`/`resolved_*`/`summary`/`reopened_scope`/`affected_dimensions`).

### Core Domain Services & Lifecycle Hooks
- `packages/core/post-closure-events.ts`: cycle-free `recordPostClosureEventInternal` performing controlled `closed -> action_pending` transitions ONLY for custody re-entry (`disposition_only`, `custody_and_after_sales`) while preserving `closed_at`, `original_closed_at`, and `QA_APPROVED` tasks.
- `packages/core/order-closure.ts`: six-dimension evaluator `evaluateOrderSixDimensionClosure` covering Inspection/Scope/Instructions/Corrections, Physical Custody/Disposals/Incidents/ReceivingExceptions (order/item/package), Independent Golden Benchmark custody transfer (`qa_approved_by` + `sealed_at` + non-empty `custody_contract_id` + `state IN ('active','frozen','expired')`), Outbound Shipment & Physical Handover completion, Financial Obligations/Accruals/Disputes/Refunds/ProcessingIntents (excluding settled `'refunded'`/`'partially_refunded'` and independent Golden `reference_renewal`), and Order Blocks/Post-Closure Events/After-Sales Tickets; plus `closeOrderWithSixDimensionGate`, `openOrderPostClosureEvent`, `resolveOrderPostClosureEvent`, `declineScopeRevisionWithExit`, `getOrderClosurePolicy`, `updateOrderClosurePolicy` (MFA + non-bypassable), `consumeOrSubstituteConsumable`, and `getWarehouseShiftHandoffSummary`.
- Integrated hooks in `packages/core/dispatch.ts` (`closeCompletedOrder` & `receiveReturn`), `packages/core/operations.ts` (`cancelOrder` cancelling open unpaid receivables, superseding statements/links, releasing `location_reservations`, declining open `scope_revisions`, and supporting authorized staff exit cancellation), `packages/core/intake.ts` (`checkIn` quarantine + `late_parcel_after_cancel` on cancelled orders), `packages/core/outbound-handover.ts` (`receiveRejectedShipmentReturn`), `packages/core/report-corrections.ts` (`openReportCorrectionCase`), `packages/core/unified-receivables.ts` (`openOrUpdateSecondaryBillingDispute`), and `packages/core/payments.ts` (legacy Stripe dispute `recordPostClosureEventInternal` + `resolvePaymentDispute` closing linked `payment_refund` tickets).

### HTTP, i18n, UI & Tests
- Wired 10 HTTP endpoints + hardened `POST /staff/orders/:id/close` in `packages/core/http.ts` (`GET /orders/:id/closure-summary`, `GET /staff/orders/:id/closure-precheck` staff-only, `POST /orders/:id/decline-scope-revision`, `POST /staff/orders/:id/decline-scope-revision`, `POST /orders/:id/post-closure-events`, `POST /staff/orders/:id/post-closure-events`, `POST /staff/order-post-closure-events/:id/resolve`, `GET/PUT /staff/admin/order-closure-policy`, `POST /staff/warehouse-consumables/:id/consume`, `GET /staff/warehouses/:id/shift-handoff`).
- Added 14 `en-US`/`zh-CN` paired error keys in `packages/core/i18n/messages.ts` (433 fixed keys total).
- Updated `app/admin-orders.tsx` (six-dimension readiness panel, post-closure event resolution UI, zero force-close bypass) and `app/customer.tsx` (customer closure summary surfacing active independent Golden Samples, in-transit shipments, and open post-closure follow-ups).
- Added `tests/pkg10-wave67-order-closure-and-reopen.test.mts` (`T67-1`–`T67-5`) and strengthened `tests/workflow.test.mts` (`PENDING_REFUND_BLOCKS_CLOSURE` and `OPEN_AFTER_SALES_TICKET` assertions before clean order closure).

---

## 3. Independent Audit Trail

- **Round-1 Reviewer** (`9f1dcd67-32c0-461d-9b31-3ab2cfd84375`): `VERDICT: FAIL | 3 P0 / 3 P1 / 4 P2` — identified staff scope-decline cancel 403 (`P0-1`), `'refunded'`/`'partially_refunded'` receivable blocker (`P0-2`), Golden `'sealed'`/`'contract_pending_payment'`/`'retrieved'` classification (`P0-3`), `cancelOrder` open `scope_revisions` deadlock (`P1-4`), `receiving_exceptions` without `order_id` (`P1-5`), `dispatch.ts::receiveReturn` missing post-closure hook (`P1-6`), `openOrderPostClosureEvent` terminal guard (`P2-7`), underlying resolution + `summary`/`reopened_scope`/`affected_dimensions` immutability (`P2-8`), legacy `payments.ts` dispute hook (`P2-9`), and `/staff` route prefix + UI refresh (`P2-10`). All 10 findings + `resolvePaymentDispute` ticket cleanup were remediated at root cause.
- **Round-2 Reviewer** (`25dd9ab7-a851-4574-bfb5-4b29b20d9f30`): **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**.

---

## 4. Verification Results (`scripts/gate.sh` 5 Stages)

- `scripts/gate.sh python-contracts`: **PASS** (`264 tasks (174 historical + 90 active), E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations`; 16/16 negative regressions OK).
- `scripts/gate.sh node-checks`: **PASS** (`tsc --noEmit` 0 errors; `check:i18n` 433 fixed keys, en-US/zh-CN complete, 16 SEO pairs).
- `GATE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_gate_w67" scripts/gate.sh database`: **PASS** (empty-DB migrations `001`–`072`, `docs/contracts/verify.sql`, and exact table/trigger immutability verified).
- `scripts/gate.sh build`: **PASS** (`QCW_DEMO=0 npx next build` compiled & statically generated cleanly).
- `TEST_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" scripts/gate.sh integration`: **PASS** (**428 / 428 tests passed, 0 failed, 0 skipped**, including `tests/pkg10-wave67-order-closure-and-reopen.test.mts` 5/5 and `tests/workflow.test.mts` 77/77).
