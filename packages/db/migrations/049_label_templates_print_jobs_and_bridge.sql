-- 049: Thermal Internal Label Templates, Printer Device Configs, Print Job Center & Readback Verification (TASK-216A / E376-E378)

-- 1. Visual Internal Label Templates (7 internal operational categories; strictly distinct from carrier waybills)
CREATE TABLE IF NOT EXISTS label_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_code text NOT NULL UNIQUE CHECK (char_length(trim(template_code)) BETWEEN 3 AND 64),
  label_type text NOT NULL CHECK (
    label_type IN (
      'item',
      'package',
      'location',
      'reference_seal',
      'exception_quarantine',
      'outbound_carton',
      'tote_station_device'
    )
  ),
  name_zh text NOT NULL CHECK (char_length(trim(name_zh)) >= 1),
  name_en text NOT NULL CHECK (char_length(trim(name_en)) >= 1),
  description_zh text,
  description_en text,
  warehouse_id uuid REFERENCES warehouses(id) ON DELETE RESTRICT,
  applicable_station_types text[] NOT NULL DEFAULT ARRAY[]::text[],
  is_default boolean NOT NULL DEFAULT false,
  active_version_id uuid,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_label_templates_one_default
  ON label_templates (label_type, COALESCE(warehouse_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE is_default = true AND status = 'active';

-- 2. Immutable Published Label Template Versions
CREATE TABLE IF NOT EXISTS label_template_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id uuid NOT NULL REFERENCES label_templates(id) ON DELETE RESTRICT,
  version_no int NOT NULL CHECK (version_no >= 1),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  size_preset text NOT NULL CHECK (size_preset IN ('compact_50x30', 'standard_80x50', 'shelf_100x60', 'custom')),
  width_mm numeric(6, 2) NOT NULL CHECK (width_mm BETWEEN 30 AND 150),
  height_mm numeric(6, 2) NOT NULL CHECK (height_mm BETWEEN 20 AND 150),
  margin_top_mm numeric(5, 2) NOT NULL DEFAULT 2 CHECK (margin_top_mm BETWEEN 0 AND 20),
  margin_right_mm numeric(5, 2) NOT NULL DEFAULT 2 CHECK (margin_right_mm BETWEEN 0 AND 20),
  margin_bottom_mm numeric(5, 2) NOT NULL DEFAULT 2 CHECK (margin_bottom_mm BETWEEN 0 AND 20),
  margin_left_mm numeric(5, 2) NOT NULL DEFAULT 2 CHECK (margin_left_mm BETWEEN 0 AND 20),
  gap_mm numeric(5, 2) NOT NULL DEFAULT 2 CHECK (gap_mm BETWEEN 0 AND 15),
  orientation text NOT NULL DEFAULT 'landscape' CHECK (orientation IN ('portrait', 'landscape')),
  dpi int NOT NULL DEFAULT 203 CHECK (dpi IN (203, 300, 600)),
  media_type text NOT NULL DEFAULT 'thermal_direct' CHECK (media_type IN ('thermal_direct', 'thermal_transfer', 'pdf_sheet')),
  barcode_format text NOT NULL DEFAULT 'CODE_128B_AND_QR' CHECK (barcode_format IN ('CODE_128B', 'QR', 'CODE_128B_AND_QR')),
  barcode_min_width_mm numeric(5, 2) NOT NULL DEFAULT 18 CHECK (barcode_min_width_mm BETWEEN 10 AND 140),
  barcode_quiet_zone_mm numeric(5, 2) NOT NULL DEFAULT 2.5 CHECK (barcode_quiet_zone_mm BETWEEN 1.5 AND 15),
  default_copies int NOT NULL DEFAULT 1 CHECK (default_copies BETWEEN 1 AND 20),
  layout_blocks jsonb NOT NULL DEFAULT '[]'::jsonb,
  validation_report jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid REFERENCES users(id),
  published_by uuid REFERENCES users(id),
  published_at timestamptz,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (template_id, version_no)
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_label_templates_active_version'
  ) THEN
    ALTER TABLE label_templates
      ADD CONSTRAINT fk_label_templates_active_version
      FOREIGN KEY (active_version_id) REFERENCES label_template_versions(id) ON DELETE RESTRICT;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION guard_label_template_versions_immutable()
RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'label_template_versions rows are immutable and cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.status IN ('published', 'archived') THEN
    IF OLD.status = 'published'
       AND NEW.status = 'archived'
       AND NEW.archived_at IS NOT NULL
       AND NEW.template_id IS NOT DISTINCT FROM OLD.template_id
       AND NEW.version_no IS NOT DISTINCT FROM OLD.version_no
       AND NEW.size_preset IS NOT DISTINCT FROM OLD.size_preset
       AND NEW.width_mm IS NOT DISTINCT FROM OLD.width_mm
       AND NEW.height_mm IS NOT DISTINCT FROM OLD.height_mm
       AND NEW.margin_top_mm IS NOT DISTINCT FROM OLD.margin_top_mm
       AND NEW.margin_right_mm IS NOT DISTINCT FROM OLD.margin_right_mm
       AND NEW.margin_bottom_mm IS NOT DISTINCT FROM OLD.margin_bottom_mm
       AND NEW.margin_left_mm IS NOT DISTINCT FROM OLD.margin_left_mm
       AND NEW.gap_mm IS NOT DISTINCT FROM OLD.gap_mm
       AND NEW.orientation IS NOT DISTINCT FROM OLD.orientation
       AND NEW.dpi IS NOT DISTINCT FROM OLD.dpi
       AND NEW.media_type IS NOT DISTINCT FROM OLD.media_type
       AND NEW.barcode_format IS NOT DISTINCT FROM OLD.barcode_format
       AND NEW.barcode_min_width_mm IS NOT DISTINCT FROM OLD.barcode_min_width_mm
       AND NEW.barcode_quiet_zone_mm IS NOT DISTINCT FROM OLD.barcode_quiet_zone_mm
       AND NEW.default_copies IS NOT DISTINCT FROM OLD.default_copies
       AND NEW.layout_blocks IS NOT DISTINCT FROM OLD.layout_blocks
       AND NEW.published_by IS NOT DISTINCT FROM OLD.published_by
       AND NEW.published_at IS NOT DISTINCT FROM OLD.published_at
    THEN
      RETURN NEW;
    END IF;

    RAISE EXCEPTION 'Published or archived label_template_versions snapshots are immutable (create a new version instead)'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_label_template_versions_immutable ON label_template_versions;
CREATE TRIGGER trg_label_template_versions_immutable
  BEFORE UPDATE OR DELETE ON label_template_versions
  FOR EACH ROW EXECUTE FUNCTION guard_label_template_versions_immutable();

-- 3. Printer & Local Print Bridge Device Configuration (extending authorized warehouse_devices)
CREATE TABLE IF NOT EXISTS printer_device_configs (
  device_id uuid PRIMARY KEY REFERENCES warehouse_devices(id) ON DELETE RESTRICT,
  warehouse_id uuid NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
  workstation_id uuid REFERENCES workstations(id) ON DELETE SET NULL,
  print_mode text NOT NULL DEFAULT 'browser_pdf' CHECK (print_mode IN ('browser_pdf', 'local_bridge', 'cloud_reserved')),
  protocol text NOT NULL DEFAULT 'pdf' CHECK (protocol IN ('pdf', 'zpl', 'tspl', 'escpos', 'system_driver', 'unknown_unverified')),
  dpi int NOT NULL DEFAULT 203 CHECK (dpi IN (203, 300, 600)),
  supported_sizes text[] NOT NULL DEFAULT ARRAY['compact_50x30', 'standard_80x50', 'shelf_100x60']::text[],
  default_label_types text[] NOT NULL DEFAULT ARRAY['item', 'package']::text[],
  bridge_endpoint_url text,
  bridge_client_version text,
  bridge_whitelist_printer_name text,
  pairing_token_hash text,
  pairing_expires_at timestamptz,
  hmac_secret_ciphertext text,
  fallback_mode text NOT NULL DEFAULT 'browser_pdf' CHECK (fallback_mode IN ('browser_pdf')),
  connection_verified_at timestamptz,
  last_test_print_at timestamptz,
  last_heartbeat_at timestamptz,
  last_error_code text,
  last_error_message text,
  configured_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_printer_device_configs_wh
  ON printer_device_configs (warehouse_id, print_mode);

-- 4. Print Job Center & Per-Sticker Readback Lifecycle
CREATE TABLE IF NOT EXISTS label_print_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_no text NOT NULL UNIQUE,
  idempotency_key text,
  warehouse_id uuid REFERENCES warehouses(id) ON DELETE RESTRICT,
  workstation_id uuid REFERENCES workstations(id) ON DELETE SET NULL,
  device_id uuid REFERENCES warehouse_devices(id) ON DELETE RESTRICT,
  template_id uuid REFERENCES label_templates(id) ON DELETE RESTRICT,
  template_version_id uuid REFERENCES label_template_versions(id) ON DELETE RESTRICT,
  label_type text NOT NULL CHECK (
    label_type IN (
      'item',
      'package',
      'location',
      'reference_seal',
      'exception_quarantine',
      'outbound_carton',
      'tote_station_device'
    )
  ),
  print_mode text NOT NULL CHECK (print_mode IN ('browser_pdf', 'local_bridge')),
  effective_mode text NOT NULL CHECK (effective_mode IN ('browser_pdf', 'local_bridge')),
  fallback_used boolean NOT NULL DEFAULT false,
  fallback_reason text,
  protocol text NOT NULL CHECK (protocol IN ('pdf', 'zpl', 'tspl', 'escpos', 'system_driver', 'unknown_unverified')),
  dpi int NOT NULL DEFAULT 203 CHECK (dpi IN (203, 300, 600)),
  size_preset text NOT NULL,
  copies int NOT NULL DEFAULT 1 CHECK (copies BETWEEN 1 AND 20),
  is_test boolean NOT NULL DEFAULT false,
  reprint_reason text,
  status text NOT NULL CHECK (
    status IN (
      'generated',
      'queued',
      'sent_to_device',
      'device_printed',
      'failed',
      'partial_failed',
      'awaiting_readback',
      'readback_verified',
      'cancelled'
    )
  ),
  pdf_file_key text,
  png_file_key text,
  command_payload text,
  command_payload_sha256 text,
  total_items int NOT NULL DEFAULT 0 CHECK (total_items >= 0),
  printed_items int NOT NULL DEFAULT 0 CHECK (printed_items >= 0),
  verified_items int NOT NULL DEFAULT 0 CHECK (verified_items >= 0),
  failed_items int NOT NULL DEFAULT 0 CHECK (failed_items >= 0),
  bridge_nonce text,
  bridge_ticket_expires_at timestamptz,
  last_error_code text,
  last_error_message text,
  created_by uuid NOT NULL REFERENCES users(id),
  cancelled_by uuid REFERENCES users(id),
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_label_print_jobs_idempotency
  ON label_print_jobs (COALESCE(warehouse_id, '00000000-0000-0000-0000-000000000000'::uuid), idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_label_print_jobs_status
  ON label_print_jobs (status, created_at DESC);

CREATE TABLE IF NOT EXISTS label_print_job_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES label_print_jobs(id) ON DELETE CASCADE,
  seq_no int NOT NULL CHECK (seq_no >= 1),
  target_type text NOT NULL CHECK (
    target_type IN (
      'item',
      'package',
      'location',
      'reference_seal',
      'exception_quarantine',
      'outbound_carton',
      'tote_station_device',
      'test_sample'
    )
  ),
  target_id uuid,
  entity_code text NOT NULL,
  label_serial text NOT NULL UNIQUE,
  rendered_fields jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_reprint boolean NOT NULL DEFAULT false,
  print_sequence_no int NOT NULL DEFAULT 1 CHECK (print_sequence_no >= 1),
  status text NOT NULL CHECK (
    status IN (
      'generated',
      'queued',
      'sent_to_device',
      'device_printed',
      'failed',
      'awaiting_readback',
      'readback_verified',
      'voided',
      'quarantined'
    )
  ),
  voided_reason text,
  voided_by uuid REFERENCES users(id),
  voided_at timestamptz,
  readback_verified_at timestamptz,
  readback_verified_by uuid REFERENCES users(id),
  readback_scanner_device_id uuid REFERENCES warehouse_devices(id),
  last_error_code text,
  last_error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id, seq_no)
);

CREATE INDEX IF NOT EXISTS idx_label_print_job_items_target
  ON label_print_job_items (target_type, target_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_label_print_job_items_entity_code
  ON label_print_job_items (upper(entity_code));

-- 5. Append-Only Print & Readback Audit Event Ledger
CREATE TABLE IF NOT EXISTS label_print_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES label_print_jobs(id) ON DELETE RESTRICT,
  job_item_id uuid REFERENCES label_print_job_items(id) ON DELETE RESTRICT,
  event_type text NOT NULL,
  from_status text,
  to_status text,
  actor_id uuid REFERENCES users(id),
  device_id uuid REFERENCES warehouse_devices(id),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_label_print_events_job
  ON label_print_events (job_id, created_at ASC);

CREATE OR REPLACE FUNCTION guard_label_print_events_immutable()
RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'label_print_events is append-only and cannot be modified or deleted'
    USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_label_print_events_immutable ON label_print_events;
CREATE TRIGGER trg_label_print_events_immutable
  BEFORE UPDATE OR DELETE ON label_print_events
  FOR EACH ROW EXECUTE FUNCTION guard_label_print_events_immutable();

-- 6. Seed 7 Default Published Internal Thermal Label Templates (v1)
DO $$
DECLARE
  tpl_row RECORD;
  v_tpl_id uuid;
  v_ver_id uuid;
BEGIN
  FOR tpl_row IN
    SELECT * FROM (
      VALUES
        (
          'TPL-ITEM-STD',
          'item',
          '标准实物条码标签（80×50mm）',
          'Standard Physical Item Label (80x50mm)',
          ARRAY['A_receiving', 'B_inspection_shoot', 'C_pack_handover']::text[],
          'standard_80x50',
          80.00::numeric,
          50.00::numeric,
          '[{"id":"hdr","type":"text","field":"title","label":"Item","x":2,"y":2,"w":54,"h":7,"font_size":10,"bold":true,"align":"left","overflow":"truncate","max_chars":28},{"id":"meta1","type":"text","field":"variant_summary","label":"Spec","x":2,"y":10,"w":54,"h":6,"font_size":8,"bold":false,"align":"left","overflow":"truncate","max_chars":28},{"id":"meta2","type":"text","field":"order_public_no","label":"Order","x":2,"y":17,"w":54,"h":6,"font_size":8,"bold":false,"align":"left","overflow":"truncate","max_chars":24},{"id":"qr","type":"qr","field":"qr_payload","label":"QR","x":58,"y":2,"w":20,"h":20,"align":"center","overflow":"clip"},{"id":"bc","type":"barcode_128","field":"entity_code","label":"Barcode","x":2,"y":25,"w":76,"h":16,"align":"center","overflow":"clip"},{"id":"ft","type":"text","field":"entity_code","label":"Code","x":2,"y":42,"w":76,"h":6,"font_size":9,"bold":true,"align":"center","overflow":"truncate","max_chars":32}]'::jsonb
        ),
        (
          'TPL-PKG-STD',
          'package',
          '入库包裹内部标签（80×50mm）',
          'Inbound Package Label (80x50mm)',
          ARRAY['A_receiving']::text[],
          'standard_80x50',
          80.00::numeric,
          50.00::numeric,
          '[{"id":"hdr","type":"text","field":"receiving_code","label":"RecCode","x":2,"y":2,"w":54,"h":7,"font_size":10,"bold":true,"align":"left","overflow":"truncate","max_chars":24},{"id":"meta1","type":"text","field":"received_date","label":"Date","x":2,"y":10,"w":54,"h":6,"font_size":8,"bold":false,"align":"left","overflow":"truncate","max_chars":24},{"id":"meta2","type":"text","field":"waybill_summary","label":"Waybill","x":2,"y":17,"w":54,"h":6,"font_size":8,"bold":false,"align":"left","overflow":"truncate","max_chars":28},{"id":"qr","type":"qr","field":"qr_payload","label":"QR","x":58,"y":2,"w":20,"h":20,"align":"center","overflow":"clip"},{"id":"bc","type":"barcode_128","field":"entity_code","label":"Barcode","x":2,"y":25,"w":76,"h":16,"align":"center","overflow":"clip"},{"id":"ft","type":"text","field":"entity_code","label":"Package Code","x":2,"y":42,"w":76,"h":6,"font_size":9,"bold":true,"align":"center","overflow":"truncate","max_chars":32}]'::jsonb
        ),
        (
          'TPL-LOC-STD',
          'location',
          '库位稳定条码标签（100×60mm）',
          'Storage Location Bin Label (100x60mm)',
          ARRAY['A_receiving', 'C_pack_handover']::text[],
          'shelf_100x60',
          100.00::numeric,
          60.00::numeric,
          '[{"id":"hdr","type":"text","field":"warehouse_code","label":"Warehouse","x":2,"y":2,"w":68,"h":8,"font_size":11,"bold":true,"align":"left","overflow":"truncate","max_chars":24},{"id":"meta1","type":"text","field":"zone","label":"Zone","x":2,"y":11,"w":68,"h":7,"font_size":9,"bold":false,"align":"left","overflow":"truncate","max_chars":28},{"id":"meta2","type":"text","field":"aisle_rack_shelf_bin","label":"Position","x":2,"y":19,"w":68,"h":7,"font_size":9,"bold":false,"align":"left","overflow":"truncate","max_chars":28},{"id":"qr","type":"qr","field":"qr_payload","label":"QR","x":74,"y":2,"w":24,"h":24,"align":"center","overflow":"clip"},{"id":"bc","type":"barcode_128","field":"entity_code","label":"Barcode","x":2,"y":30,"w":96,"h":19,"align":"center","overflow":"clip"},{"id":"ft","type":"text","field":"entity_code","label":"Bin Code","x":2,"y":50,"w":96,"h":7,"font_size":10,"bold":true,"align":"center","overflow":"truncate","max_chars":32}]'::jsonb
        ),
        (
          'TPL-REF-SEAL',
          'reference_seal',
          '确认样封存标签（80×50mm）',
          'Golden Sample Seal Label (80x50mm)',
          ARRAY['B_inspection_shoot', 'C_pack_handover']::text[],
          'standard_80x50',
          80.00::numeric,
          50.00::numeric,
          '[{"id":"hdr","type":"badge","field":"status_badge","label":"Status","x":2,"y":2,"w":54,"h":7,"font_size":10,"bold":true,"align":"left","overflow":"truncate","max_chars":24},{"id":"meta1","type":"text","field":"seal_code","label":"Seal","x":2,"y":10,"w":54,"h":6,"font_size":9,"bold":true,"align":"left","overflow":"truncate","max_chars":28},{"id":"meta2","type":"text","field":"do_not_open_notice","label":"Notice","x":2,"y":17,"w":54,"h":6,"font_size":8,"bold":false,"align":"left","overflow":"truncate","max_chars":32},{"id":"qr","type":"qr","field":"qr_payload","label":"QR","x":58,"y":2,"w":20,"h":20,"align":"center","overflow":"clip"},{"id":"bc","type":"barcode_128","field":"entity_code","label":"Barcode","x":2,"y":25,"w":76,"h":16,"align":"center","overflow":"clip"},{"id":"ft","type":"text","field":"entity_code","label":"Code","x":2,"y":42,"w":76,"h":6,"font_size":9,"bold":true,"align":"center","overflow":"truncate","max_chars":32}]'::jsonb
        ),
        (
          'TPL-EXC-QUAR',
          'exception_quarantine',
          '异常隔离冻结标签（80×50mm）',
          'Exception Quarantine Hold Label (80x50mm)',
          ARRAY['A_receiving', 'B_inspection_shoot', 'C_pack_handover']::text[],
          'standard_80x50',
          80.00::numeric,
          50.00::numeric,
          '[{"id":"hdr","type":"badge","field":"hold_banner","label":"Hold","x":2,"y":2,"w":54,"h":7,"font_size":10,"bold":true,"align":"left","overflow":"truncate","max_chars":26},{"id":"meta1","type":"text","field":"exception_code","label":"Exception","x":2,"y":10,"w":54,"h":6,"font_size":8,"bold":true,"align":"left","overflow":"truncate","max_chars":28},{"id":"meta2","type":"text","field":"reason_summary","label":"Reason","x":2,"y":17,"w":54,"h":6,"font_size":8,"bold":false,"align":"left","overflow":"truncate","max_chars":30},{"id":"qr","type":"qr","field":"qr_payload","label":"QR","x":58,"y":2,"w":20,"h":20,"align":"center","overflow":"clip"},{"id":"bc","type":"barcode_128","field":"entity_code","label":"Barcode","x":2,"y":25,"w":76,"h":16,"align":"center","overflow":"clip"},{"id":"ft","type":"text","field":"entity_code","label":"Code","x":2,"y":42,"w":76,"h":6,"font_size":9,"bold":true,"align":"center","overflow":"truncate","max_chars":32}]'::jsonb
        ),
        (
          'TPL-OUT-CARTON',
          'outbound_carton',
          '出库内部箱贴标签（100×60mm）',
          'Internal Outbound Carton Label (100x60mm)',
          ARRAY['C_pack_handover']::text[],
          'shelf_100x60',
          100.00::numeric,
          60.00::numeric,
          '[{"id":"hdr","type":"text","field":"batch_no","label":"Batch","x":2,"y":2,"w":68,"h":8,"font_size":11,"bold":true,"align":"left","overflow":"truncate","max_chars":28},{"id":"meta1","type":"text","field":"carton_index","label":"Carton","x":2,"y":11,"w":68,"h":7,"font_size":9,"bold":false,"align":"left","overflow":"truncate","max_chars":28},{"id":"meta2","type":"text","field":"item_count","label":"Qty","x":2,"y":19,"w":68,"h":7,"font_size":9,"bold":false,"align":"left","overflow":"truncate","max_chars":24},{"id":"qr","type":"qr","field":"qr_payload","label":"QR","x":74,"y":2,"w":24,"h":24,"align":"center","overflow":"clip"},{"id":"bc","type":"barcode_128","field":"entity_code","label":"Barcode","x":2,"y":30,"w":96,"h":19,"align":"center","overflow":"clip"},{"id":"ft","type":"text","field":"entity_code","label":"Internal Code","x":2,"y":50,"w":96,"h":7,"font_size":10,"bold":true,"align":"center","overflow":"truncate","max_chars":32}]'::jsonb
        ),
        (
          'TPL-TOTE-DEV',
          'tote_station_device',
          '周转箱/工位/设备标签（50×30mm）',
          'Tote / Workstation / Device Label (50x30mm)',
          ARRAY['A_receiving', 'B_inspection_shoot', 'C_pack_handover']::text[],
          'compact_50x30',
          50.00::numeric,
          30.00::numeric,
          '[{"id":"hdr","type":"text","field":"object_name","label":"Name","x":2,"y":2,"w":32,"h":5,"font_size":8,"bold":true,"align":"left","overflow":"truncate","max_chars":18},{"id":"meta1","type":"text","field":"purpose_summary","label":"Purpose","x":2,"y":8,"w":32,"h":4,"font_size":7,"bold":false,"align":"left","overflow":"truncate","max_chars":18},{"id":"qr","type":"qr","field":"qr_payload","label":"QR","x":36,"y":2,"w":12,"h":12,"align":"center","overflow":"clip"},{"id":"bc","type":"barcode_128","field":"entity_code","label":"Barcode","x":2,"y":16,"w":46,"h":8,"align":"center","overflow":"clip"},{"id":"ft","type":"text","field":"entity_code","label":"Code","x":2,"y":25,"w":46,"h":3,"font_size":7,"bold":true,"align":"center","overflow":"truncate","max_chars":24}]'::jsonb
        )
    ) AS v(template_code, label_type, name_zh, name_en, station_types, size_preset, width_mm, height_mm, layout_blocks)
  LOOP
    INSERT INTO label_templates (
      template_code, label_type, name_zh, name_en,
      description_zh, description_en,
      applicable_station_types, is_default, status
    ) VALUES (
      tpl_row.template_code,
      tpl_row.label_type,
      tpl_row.name_zh,
      tpl_row.name_en,
      '系统预置标准内部热敏标签模板（非外部快递面单）。',
      'Pre-seeded internal thermal label template (not an external carrier waybill).',
      tpl_row.station_types,
      true,
      'active'
    )
    ON CONFLICT (template_code) DO NOTHING
    RETURNING id INTO v_tpl_id;

    IF v_tpl_id IS NOT NULL THEN
      INSERT INTO label_template_versions (
        template_id, version_no, status, size_preset, width_mm, height_mm,
        dpi, media_type, barcode_format, barcode_min_width_mm, barcode_quiet_zone_mm,
        default_copies, layout_blocks, validation_report, published_at
      ) VALUES (
        v_tpl_id,
        1,
        'published',
        tpl_row.size_preset,
        tpl_row.width_mm,
        tpl_row.height_mm,
        203,
        'thermal_direct',
        'CODE_128B_AND_QR',
        18.00,
        2.50,
        1,
        tpl_row.layout_blocks,
        '{"valid":true,"warnings":[],"seeded":true}'::jsonb,
        now()
      )
      RETURNING id INTO v_ver_id;

      UPDATE label_templates
      SET active_version_id = v_ver_id
      WHERE id = v_tpl_id;
    END IF;
  END LOOP;
END $$;
