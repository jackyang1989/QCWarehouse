-- TASK-203 (PKG-5 Wave 29 · E413–E417): Website CMS, Bilingual Translation, Non-Author Approval/Publish/Rollback, Public Media Isolation, SEO & Privacy-Safe Funnel
-- Strictly additive migration preserving 001-035 and immutable historical CMS page versions.

create table if not exists public_media_assets (
  id uuid primary key default gen_random_uuid(),
  asset_key text not null unique check (asset_key ~ '^[a-z0-9][a-z0-9_-]{1,79}$'),
  public_url text not null check (
    (public_url ~ '^/(marketing|brand)/[A-Za-z0-9/_.-]+$' or public_url ~ '^https://[A-Za-z0-9.-]+/.+$')
    and public_url not like '%..%'
    and public_url not like '%\\%'
    and public_url !~* '(/api/|/private/|/orders/|/evidence/|javascript:|vbscript:|data:)'
  ),
  mime_type text not null default 'image/webp' check (mime_type in ('image/webp','image/png','image/jpeg','image/avif')),
  width_px int check (width_px is null or width_px between 16 and 8192),
  height_px int check (height_px is null or height_px between 16 and 8192),
  alt_zh text not null check (char_length(trim(alt_zh)) >= 2 and char_length(alt_zh) <= 300),
  alt_en text not null check (char_length(trim(alt_en)) >= 2 and char_length(alt_en) <= 300),
  usage_scope text not null default 'marketing' check (usage_scope in ('marketing','sample_report','brand','og_image')),
  license_status text not null default 'synthetic_demo' check (
    license_status in ('owned','licensed','synthetic_demo','authorized_redacted','revoked')
  ),
  demonstration_badge boolean not null default false,
  source_origin text not null default 'internal_studio' check (char_length(trim(source_origin)) between 2 and 120),
  redaction_reviewed_by uuid references users(id),
  redaction_reviewed_at timestamptz,
  revoked_at timestamptz,
  revoked_by uuid references users(id),
  revoked_reason text,
  downloaded_copies_note text,
  version int not null default 1 check (version >= 1),
  created_by uuid references users(id),
  updated_by uuid references users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint public_media_redaction_check check (
    license_status <> 'authorized_redacted'
    or (redaction_reviewed_by is not null and redaction_reviewed_at is not null)
  ),
  constraint public_media_revocation_check check (
    license_status <> 'revoked'
    or (revoked_at is not null and revoked_by is not null and revoked_reason is not null and char_length(trim(revoked_reason)) >= 4)
  )
);

create table if not exists cms_pages (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (
    slug ~ '^/([a-z0-9-]+(/[a-z0-9-]+)*)?$'
    and slug not like '//%'
    and slug !~ '^/(admin|wh|api|account|orders|parcels|items|reports|billing|support|actions|notifications|login|signup|onboarding|staff|checkout|gone|preview|r)(/|$)'
  ),
  page_kind text not null check (
    page_kind in ('home','catalog','service','categories','workflow','pricing','report_guide','faq','contact','legal')
  ),
  status text not null default 'draft' check (status in ('draft','in_review','published','archived')),
  indexable boolean not null default true,
  nav_group text not null default 'none' check (nav_group in ('header','footer_services','footer_company','footer_legal','none')),
  nav_order int not null default 100 check (nav_order between 0 and 9999),
  nav_label_zh text not null check (char_length(trim(nav_label_zh)) between 1 and 80),
  nav_label_en text not null check (char_length(trim(nav_label_en)) between 1 and 80),
  seo_title_zh text not null check (char_length(trim(seo_title_zh)) between 2 and 180),
  seo_title_en text not null check (char_length(trim(seo_title_en)) between 2 and 180),
  seo_description_zh text not null check (char_length(trim(seo_description_zh)) between 4 and 400),
  seo_description_en text not null check (char_length(trim(seo_description_en)) between 4 and 400),
  og_image_asset_id uuid references public_media_assets(id) on delete set null,
  draft_blocks jsonb not null default '[]'::jsonb,
  structured_refs jsonb not null default '{}'::jsonb,
  draft_revision int not null default 1 check (draft_revision >= 1),
  active_version_id uuid,
  submitted_by uuid references users(id),
  submitted_at timestamptz,
  submit_note text,
  archived_at timestamptz,
  archived_by uuid references users(id),
  archive_reason text,
  created_by uuid references users(id),
  updated_by uuid references users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint cms_pages_archived_indexable_check check (status <> 'archived' or indexable = false)
);

create table if not exists cms_page_versions (
  id uuid primary key default gen_random_uuid(),
  page_id uuid not null references cms_pages(id) on delete cascade,
  version int not null check (version > 0),
  state text not null default 'PUBLISHED' check (state in ('PUBLISHED','REVOKED')),
  is_system_seed boolean not null default false,
  snapshot jsonb not null,
  diff_summary jsonb not null default '{}'::jsonb,
  rollback_from_version int check (rollback_from_version is null or rollback_from_version >= 1),
  submitted_by uuid references users(id),
  approved_by uuid references users(id),
  effective_from timestamptz not null default now(),
  published_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_by uuid references users(id),
  revoked_reason text,
  unique (page_id, version),
  constraint cms_versions_human_sod check (
    is_system_seed = true
    or rollback_from_version is not null
    or (submitted_by is not null and approved_by is not null and approved_by <> submitted_by)
  ),
  constraint cms_versions_revoked_check check (
    state <> 'REVOKED'
    or (revoked_at is not null and revoked_by is not null and revoked_reason is not null)
  )
);

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'cms_pages_active_version_fk'
  ) then
    alter table cms_pages
      add constraint cms_pages_active_version_fk
      foreign key (active_version_id) references cms_page_versions(id);
  end if;
end $$;

create or replace function cms_page_versions_freeze_fn()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'CMS_VERSION_IMMUTABLE: cms_page_versions rows cannot be deleted' using errcode = '23514';
  end if;
  if old.page_id is distinct from new.page_id
     or old.version is distinct from new.version
     or old.is_system_seed is distinct from new.is_system_seed
     or old.snapshot is distinct from new.snapshot
     or old.diff_summary is distinct from new.diff_summary
     or old.rollback_from_version is distinct from new.rollback_from_version
     or old.submitted_by is distinct from new.submitted_by
     or old.approved_by is distinct from new.approved_by
     or old.effective_from is distinct from new.effective_from
     or old.published_at is distinct from new.published_at then
    raise exception 'CMS_VERSION_IMMUTABLE: snapshot and approval history cannot be mutated' using errcode = '23514';
  end if;
  if not (old.state = 'PUBLISHED' and new.state = 'REVOKED') then
    raise exception 'CMS_VERSION_IMMUTABLE: only PUBLISHED -> REVOKED state transition is permitted' using errcode = '23514';
  end if;
  return new;
end;
$$;

drop trigger if exists cms_page_versions_freeze_guard on cms_page_versions;
create trigger cms_page_versions_freeze_guard
  before update or delete on cms_page_versions
  for each row execute function cms_page_versions_freeze_fn();

create table if not exists cms_preview_tokens (
  id uuid primary key default gen_random_uuid(),
  page_id uuid not null references cms_pages(id) on delete cascade,
  token_hash text not null unique,
  draft_revision int not null check (draft_revision >= 1),
  viewport text not null default 'desktop' check (viewport in ('desktop','mobile')),
  service_state_sim text not null default 'live' check (service_state_sim in ('live','paused','capacity_limited')),
  created_by uuid not null references users(id),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public_funnel_events (
  id uuid primary key default gen_random_uuid(),
  event_type text not null check (
    event_type in (
      'page_view',
      'estimate_started',
      'estimate_succeeded',
      'estimate_manual_quote',
      'inquiry_submitted',
      'cta_checkout_click'
    )
  ),
  route_path text not null check (route_path like '/%' and route_path not like '//%' and char_length(route_path) <= 200),
  locale text not null check (locale in ('en-US','zh-CN')),
  source_channel text not null default 'direct' check (
    source_channel in ('direct','organic','referral','campaign','internal')
  ),
  outcome_code text check (outcome_code is null or outcome_code ~ '^[A-Z0-9_]{2,64}$'),
  service_code text check (service_code is null or service_code ~ '^[a-z0-9_]{2,40}$'),
  occurred_at timestamptz not null default now()
);

create index if not exists idx_cms_pages_status_indexable on cms_pages(status, indexable, nav_group, nav_order);
create index if not exists idx_cms_page_versions_page_ver on cms_page_versions(page_id, version desc);
create index if not exists idx_cms_preview_tokens_lookup on cms_preview_tokens(page_id, expires_at desc);
create index if not exists idx_public_media_assets_status on public_media_assets(license_status, usage_scope);
create index if not exists idx_public_funnel_events_window on public_funnel_events(occurred_at desc, event_type, locale, source_channel);
