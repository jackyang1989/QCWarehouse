# PKG-10 Wave 69 (`TASK-232` · `E586–E591`) Verification Dossier

## 1. Scope & Baseline
- **Task**: `TASK-232` — `PKG-10 Wave 69 · E586–E591 · 专业异步客服中心` (`COM18`, `COM19`, `COM20`, `COM21`, `I18N08`, `AI12`, `AI24`, `F01`, `T54`)
- **Rollback Baseline Commit (`main`)**: `a93ee20e66399b87289c82b25e7e5eacc07a09f6` (`a93ee20`)
- **Protected Boundaries Verified Untouched**:
  - `packages/db/migrations/001_*` .. `073_*`: untouched
  - `docs/contracts/*` (`schema.sql`, `core.openapi.yaml`, `verify.sql`, `check.py`): untouched
  - Frozen authority `01–116` spec: untouched
  - `packages/core/portal-routes.ts`, `packages/core/authz-contract.ts`: untouched
  - `docs/开发排期与任务台账.md` `## L04` (`PRODUCTION_NOT_READY`): untouched

## 2. Pre-074 Isolated Backup & Restore Drill
- **Baseline Git SHA**: `a93ee20e66399b87289c82b25e7e5eacc07a09f6`
- **Assertions Passed**: `all_assertions_passed: true`
- **Migrations Verified**: `73` (`immutable_triggers_verified: 5`)
- **Dump SHA-256**: `b801fc7d9afde2c1eb336e402f501f2c83a1c4eee7cf8856c63daa709f3d5997` (`2,327,094` bytes)
- **Manifest SHA-256**: `b9a526cefa8e122ac2fab93efae4f76cced9e0aaa33ac64ece36219ca1289582`
- **Corrupt Backup Rejected**: `true`
- **Measured RPO / RTO**: `rpo_seconds=1`, `rto_ms=3426`

## 3. Schema & Core Delivery Summary
- **Migration `packages/db/migrations/074_support_center_workbench_translations_and_collab.sql`**:
  - Extends `tickets` and `ticket_events` cleanly with additive columns (`taxonomy_code`, `priority`, `assigned_team`, `original_locale`, `source_channel`, `external_contact_channel`, `external_reference`, `first_human_reply_at`, `reopen_count`, `merged_into_ticket_id`, `delivered_locale`, `delivered_body_snapshot`, `actual_communicated_at`, `actual_communicated_at_unknown`, etc.).
  - Creates `support_categories` (10 seeded categories), `support_quick_replies` (6 seeded bilingual quick-reply templates with placeholder definitions), `ticket_message_translations` (with `guard_ticket_message_translations()` `55000` trigger blocking `DELETE` and locking frozen snapshots + revised translation/status/review fields once `frozen_at IS NOT NULL`), `ticket_collaborations`, `ticket_drafts`, append-only `ticket_merge_links` (`55000`), and append-only `ticket_lifecycle_history` (`55000`).
- **Core Modules**:
  - `packages/core/support-center.ts`: Customer Support Center overview/create/confirm-or-reopen (closed cases spawn linked tracked follow-up tickets and notify support queue via `ticket.created`), staff 3-pane workbench & KPI overview (truthful `null` metrics when zero replies exist), proactive/manual Email/WhatsApp logging (`actual_communicated_at_unknown`), drafts, batch assign (`<=50`), metadata governance, same-org merge & controlled reopen, bidirectional EN↔ZH translation (`SUPPORT_INBOUND_TRANSLATE` / `SUPPORT_OUTBOUND_TRANSLATE`) + `syncCompletedTicketTranslationJob` + `manual_only` AI fallback + high-risk keyword detection & confirmation freeze (`409 HIGH_RISK_REPLY_CONFIRMATION_REQUIRED` / `409 INVALID_STATE` on frozen re-translation), and collaboration bridges (`reinspection_retest` / `report_correction` -> `report-corrections.ts` with honest `outbound_limitation_review` when shipped; `scope_supplement_quote` -> `unified-receivables.ts`; `refund_request` -> verified same-org `billing_payment_intents` before `requestSecondaryBillingRefund`).
  - `packages/core/tickets.ts`: Enforces `visibility = 'public'` + `delivered_body_snapshot` isolation on customer reads and exposes `merged_into_ticket_id` in `caseDetail`.
  - `packages/core/ai-translation-service.ts`: Dispatches terminal `ticket_events` job updates to `syncCompletedTicketTranslationJob(db, job.id)` across all 4 `processTranslationJob` completion/cancellation/failure paths.
  - `packages/core/http.ts`, `packages/core/i18n/messages.ts`, `app/ticket-desk.tsx`: 19 Wave 69 endpoints, 10 paired bilingual error codes (`453` fixed keys), customer confirm/reopen panels, and 3-pane staff workbench UI.

## 4. Independent Read-Only Audits
- **Round-1 (`89cf0454-3118-4a76-807d-fbbace10ec52`)**: `VERDICT: FAIL | 0 P0 / 2 P1 / 2 P2`:
  - `[P1]` Missing same-org ownership verification on `billing_payment_intents` inside `refund_request` collaboration.
  - `[P1]` Missing `ticket_events` completion hook in `processTranslationJob` + status/candidate extraction mismatch in `translateTicketEventMessage`.
  - `[P2]` Missing pre-freeze guard on `translateTicketEventMessage` re-translation + `human_revised_translation`/`effective_translation` immutability coverage in `074` trigger.
  - `[P2]` Missing `merged_into_ticket_id` in `caseDetail` and missing `ticket.created` queue notification on closed-case follow-up ticket creation.
- **Round-2 (`89cf0454-3118-4a76-807d-fbbace10ec52`)**: Verified all 4 fixes and regression assertions in `T69-1`, `T69-3`, `T69-4`, `T69-5`:
  - **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**

## 5. Full 5-Stage Gate Verification (`scripts/gate.sh`)
- `scripts/gate.sh python-contracts`: `264 tasks (174 historical + 90 active), E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations` — `Ran 16 tests in 5.169s — OK`.
- `scripts/gate.sh node-checks`: `tsc --noEmit` (0 errors) + `check:i18n` (`453 fixed keys (en-US/zh-CN complete, 0 placeholder mismatches, 16 SEO routes paired)`).
- `scripts/gate.sh database`: Empty DB `qcw_gate_w69` migrated cleanly `001` through `074` + `docs/contracts/verify.sql` + exact table/trigger immutability verified.
- `scripts/gate.sh build`: `QCW_DEMO=0 npx next build` compiled and optimized cleanly (`exit 0`).
- `scripts/gate.sh integration`: Disposable DB `qcw_test-gate-1796562379-49371` — **`tests 438 | pass 438 | fail 0 | cancelled 0 | skipped 0 | todo 0 | duration_ms 258829.836667`** (including `T69-1`–`T69-5` 5/5 PASS and all cross-wave suites).
