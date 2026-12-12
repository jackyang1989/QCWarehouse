-- Existing categories (including PLANNED inquiry options) remain unchanged.
-- A proposed name is not yet a catalog category. Each new source has its own
-- translation identity so a late job can never target the replacement draft.
CREATE TABLE category_label_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9_-]{1,63}$'),
  category_id uuid REFERENCES categories(id),
  base_revision int NOT NULL CHECK (base_revision >= 0),
  previous_labels jsonb,
  source_revision int NOT NULL CHECK (source_revision > 0),
  source_locale text NOT NULL CHECK (source_locale IN ('zh-CN','en-US')),
  source_text text NOT NULL CHECK (char_length(btrim(source_text)) BETWEEN 1 AND 100),
  source_hash text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  source_author uuid NOT NULL REFERENCES users(id),
  auto_fill boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','superseded','withdrawn','published')),
  published_translation_id uuid UNIQUE REFERENCES i18n_dynamic_translations(id),
  published_labels jsonb,
  published_by uuid REFERENCES users(id),
  published_at timestamptz,
  UNIQUE (slug,source_revision),
  CHECK ((base_revision = 0 AND previous_labels IS NULL)
      OR (base_revision > 0 AND category_id IS NOT NULL AND previous_labels IS NOT NULL)),
  CHECK ((state = 'published' AND category_id IS NOT NULL AND published_by IS NOT NULL
            AND published_by <> source_author AND published_at IS NOT NULL AND published_translation_id IS NOT NULL
            AND published_labels IS NOT NULL AND published_labels ?& ARRAY['zh-CN','en'])
      OR (state <> 'published' AND published_by IS NULL AND published_at IS NULL
            AND published_translation_id IS NULL AND published_labels IS NULL))
);
CREATE UNIQUE INDEX category_label_one_draft ON category_label_drafts(slug) WHERE state='draft';

CREATE FUNCTION protect_category_label_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR OLD.state <> 'draft' OR NEW.state='draft'
     OR (OLD.category_id IS DISTINCT FROM NEW.category_id AND (OLD.category_id IS NOT NULL OR NEW.state <> 'published'))
     OR (NEW.id,NEW.slug,NEW.base_revision,NEW.previous_labels,NEW.source_revision,NEW.source_locale,
         NEW.source_text,NEW.source_hash,NEW.source_author,NEW.auto_fill,NEW.created_at)
        IS DISTINCT FROM
        (OLD.id,OLD.slug,OLD.base_revision,OLD.previous_labels,OLD.source_revision,OLD.source_locale,
         OLD.source_text,OLD.source_hash,OLD.source_author,OLD.auto_fill,OLD.created_at) THEN
    RAISE EXCEPTION 'Category name source and history are immutable' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER category_label_history BEFORE UPDATE OR DELETE ON category_label_drafts
FOR EACH ROW EXECUTE FUNCTION protect_category_label_source();

-- Serialize incoming target revisions against the final selection, including
-- candidates created through the shared editor. Old jobs stay on their source.
CREATE FUNCTION bind_category_label_target() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d category_label_drafts%ROWTYPE;
BEGIN
  SELECT * INTO d FROM category_label_drafts WHERE id=NEW.entity_id FOR SHARE;
  IF NOT FOUND OR (TG_OP='INSERT' AND d.state <> 'draft') OR NEW.field_key <> 'display_name' OR NEW.source_locale <> d.source_locale
     OR NEW.source_revision <> d.source_revision OR NEW.source_hash <> d.source_hash
     OR NEW.source_text IS DISTINCT FROM d.source_text
     OR NEW.locale <> (CASE d.source_locale WHEN 'zh-CN' THEN 'en-US' ELSE 'zh-CN' END) THEN
    RAISE EXCEPTION 'Category translation does not match its source' USING ERRCODE='23514';
  END IF;
  IF NEW.status='published' AND
     (d.state <> 'published' OR d.published_translation_id IS DISTINCT FROM NEW.id) THEN
    RAISE EXCEPTION 'Category translation requires a catalog release' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER category_label_publication BEFORE UPDATE OF status ON i18n_dynamic_translations
FOR EACH ROW WHEN (NEW.entity_type='category_label_draft' AND NEW.status='published') EXECUTE FUNCTION bind_category_label_target();
CREATE TRIGGER category_label_insert BEFORE INSERT ON i18n_dynamic_translations
FOR EACH ROW WHEN (NEW.entity_type='category_label_draft') EXECUTE FUNCTION bind_category_label_target();
