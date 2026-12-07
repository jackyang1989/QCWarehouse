-- PKG-10 Wave 77 (TASK-214B): Expand mobile_offline_drafts.draft_kind to support
-- full mobile warehouse operational drafts (putaway_move, stocktake_scan, pick_scan)
-- while keeping pack/seal/waybill/handover strictly online with live payment & freeze guards.

ALTER TABLE mobile_offline_drafts
  DROP CONSTRAINT IF EXISTS mobile_offline_drafts_draft_kind_check;

ALTER TABLE mobile_offline_drafts
  ADD CONSTRAINT mobile_offline_drafts_draft_kind_check
  CHECK (draft_kind IN (
    'scan_note',
    'receiving_intake',
    'exception_report',
    'putaway_move',
    'stocktake_scan',
    'pick_scan'
  ));
