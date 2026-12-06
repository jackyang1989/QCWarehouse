# PKG-8 Wave 60 Verification Record (`TASK-221` · E530–E532 · RP-05 / §50 & §91.6)

## 1. Task Identity & Baseline

- **Task**: `TASK-221 / PKG-8 · E530–E532` — 报告纠错、复检与基准影响（`RP-05`、`§50`、`§91.6`）
- **Rollback Baseline Commit**: `6078a6e` (`TASK-230`)
- **Migration**: `packages/db/migrations/068_report_corrections_reinspection_and_benchmark_impact.sql` (strictly additive; historical `001`–`067`, `docs/contracts/*`, `staffTabs`, `PUBLIC_ROUTE_SEO`, and `L04` untouched)

## 2. Pre-068 Isolated Backup & Restore Drill

Executed against isolated database `qcw_test`:

- `SOURCE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" npm run ops:backup-verify`
- Result: **PASS** (`migrations_verified=67`, `dump_sha256=4cc93ad3a53bed2846d85e48680e3747f9909823cf2cec7b3024483bc1797530`, `corrupt_backup_rejected=true`, `rpo_seconds=1`, `rto_ms=2893`)

## 3. Delivered Implementation & Audit Remediations

1. **Migration `068` (`55000` Guards & SoD)**:
   - `report_correction_cases` (DB SoD `CHECK (revoked_approved_by IS NULL OR revoked_approved_by <> opened_by)`, immutable baseline trigger, terminal `superseded`/`closed_with_limitations` full-row lock)
   - `report_release_status_overrides` (append-only `55000` trigger: `under_revision`, `revoked`, `superseded_by_revision` — never mutating `report_publish_releases` or `report_fact_versions`)
   - `report_correction_benchmark_impacts` (tracks `previous_benchmark_state`, `referencing_order_ids`, `referencing_report_ids`; immutable after `restored`/`retired`)
   - `report_correction_notifications` (append-only `55000` trigger storing recipient delivery records, outbox link, and explicit external-recall disclaimer)
2. **Domain & API (`packages/core/report-corrections.ts`, `customer-reports.ts`, `compare-golden-desk.ts`, `report-qa-publish.ts`, `unified-receivables.ts`, `ordinary-storage.ts`, `http.ts`, `worker.ts`, `communications.ts`, `email.ts`, `i18n/messages.ts`)**:
   - **Non-overwriting corrections**: Opening a case revokes active `business_report_shares`, appends `under_revision` overrides across all sibling releases sharing `(business_report_id, fact_version_id)`, places `order_blocks` (`report_correction_freeze`) ONLY on orders with in-warehouse items (allowing `amendment` publish to resolve it while keeping outbound dispatch blocked), creates a `$0` `rework_zero_fee` obligation (`createPlatformReworkZeroObligation`), and pauses active storage clocks on `platform_error`.
   - **SoD + MFA Revocation & Sticky Precedence**: `approveReportReleaseRevocation` enforces `qc.qa_approve` + `requireStaffMfa` + `actor.id !== opened_by` (`403 REPORT_CORRECTION_SOD_VIOLATION`). `loadReleaseOverrideMap` enforces `'revoked'` as strictly terminal even after a later `v2` revision release, keeping QR verification `revoked` for `v1` PDF hashes and blocking shares, downloads, and CSV exports (`409 REPORT_RELEASE_REVOKED` / `409 REPORT_RELEASE_UNDER_REVISION`).
   - **Golden Benchmark Impact & Overlapping Freezes**: Freezes linked benchmarks (`BENCHMARK_FROZEN_BY_CORRECTION`), captures referencing orders/reports, preserves original pre-freeze `previous_benchmark_state` and non-correction `frozen_reason` across concurrent cases, and requires `qc.qa_approve` + MFA to restore or retire.
   - **Re-Inspection, Outbound Limitations & Clock Non-Reset**: Enforces `409 REINSPECTION_BLOCKED_OUTBOUND` when samples are out of warehouse custody and closes via `closeCorrectionWithOutboundLimitation` with `report.correction_closed_limitation` outbox notification. Revision completion checks strictly newer replacement releases and resumes only `paused_clock_ids` without resetting the 15-day post-report free window.
   - **UI & i18n**: Updated `app/report-verify-client.tsx` (bilingual correction banner + EN/ZH external-recall disclaimers), `app/report-desk.tsx`, and added 6 bilingual error codes (`387` fixed i18n keys total).

## 4. Independent Reviews & Full Unified Gate (`scripts/gate.sh all`)

- **Round-1 Independent Audit (`8c8baa26-ad17-4e26-be18-65afa69c6a97`)**: Identified `2 P0 / 3 P1 / 3 P2` (share/CSV blocking on `under_revision`/`revoked`, sticky `revoked` precedence after `v2`, overlapping benchmark `previous_benchmark_state`, monotonic replacement check, limitation outbox dispatch, sibling releases of same `fact_version_id`, terminal trigger full-row lock + ZH UI disclaimer, expanded regression coverage). All 8 items fixed at the root-cause layer.
- **Round-2 Independent Audit (`da678cc7-c4c5-4490-9ca8-cfa1593e0e6c`)**: Re-audited every fix and signed **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**.
- **Full Unified Gate (`GATE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_gate_w60" bash scripts/gate.sh all`)**:
  - `python-contracts`: **PASS** (264 tasks / 16 negative regression tests OK)
  - `node-checks`: **PASS** (`tsc --noEmit` 0 errors / `387` fixed i18n keys / `16` paired SEO routes)
  - `database`: **PASS** (`001`–`068` empty DB migrations + `docs/contracts/verify.sql` + exact immutable triggers verified)
  - `integration`: **393/393 PASS** (`0` fail, `0` skipped, including Wave 60 `T60-1`–`T60-5`)
  - `build`: **PASS** (`QCW_DEMO=0` Next.js production build)
