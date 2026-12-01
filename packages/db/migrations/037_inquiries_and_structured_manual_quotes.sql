-- PKG-5 Wave 30 (TASK-202): Inquiries, Visitor Identity Verification & Structured Manual Quotes (First Half)
-- Additive migration only. Does not modify applied migrations 001-036.

create table if not exists inquiry_verification_challenges (
  id uuid primary key default gen_random_uuid(),
  email_hash text not null,
  browser_binding_hash text not null,
  code_hmac text not null,
  attempts int not null default 0 check (attempts >= 0 and attempts <= 10),
  max_attempts int not null default 5 check (max_attempts >= 1 and max_attempts <= 10),
  expires_at timestamptz not null,
  verified_at timestamptz,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_inquiry_verify_email_created
  on inquiry_verification_challenges (email_hash, created_at desc);

create index if not exists idx_inquiry_verify_browser_created
  on inquiry_verification_challenges (browser_binding_hash, created_at desc);

create table if not exists inquiry_requests (
  id uuid primary key default gen_random_uuid(),
  public_no text not null unique,
  ticket_id uuid not null unique references tickets(id) on delete restrict,
  org_id uuid references organizations(id) on delete set null,
  submitter_user_id uuid references users(id) on delete set null,
  anonymous_draft_id uuid references anonymous_estimate_drafts(id) on delete set null,
  inquiry_type text not null default 'pre_sales_custom'
    check (inquiry_type in (
      'general',
      'pre_sales_custom',
      'over_online_limit',
      'complex_scope',
      'special_testing',
      'freight_or_bulk',
      'after_sales',
      'account_recovery'
    )),
  status text not null default 'new'
    check (status in (
      'new',
      'awaiting_verification',
      'assigned',
      'clarification_needed',
      'quote_drafting',
      'quote_sent',
      'accepted',
      'declined',
      'expired',
      'converted',
      'closed'
    )),
  priority text not null default 'normal'
    check (priority in ('low', 'normal', 'high', 'urgent')),
  source_route text not null default '/contact',
  locale text not null default 'en-US' check (locale in ('en-US', 'zh-CN')),
  contact_email_encrypted bytea not null,
  contact_email_masked text not null,
  contact_email_hash text not null,
  contact_company text,
  preferred_timezone text,
  preferred_contact_window text,
  verification_status text not null default 'unverified'
    check (verification_status in ('unverified', 'verified_guest_email', 'authenticated_customer')),
  verification_challenge_id uuid references inquiry_verification_challenges(id) on delete set null,
  verified_at timestamptz,
  subject text not null,
  description text not null,
  service_groups_snapshot jsonb not null default '[]'::jsonb,
  estimate_summary_snapshot jsonb,
  sample_count int not null default 1 check (sample_count >= 1),
  dedupe_fingerprint text not null,
  merged_into_inquiry_id uuid references inquiry_requests(id) on delete set null,
  assignee_id uuid references users(id) on delete set null,
  due_at timestamptz,
  closed_reason text,
  internal_notes text,
  revision int not null default 1 check (revision >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_inquiry_requests_status_updated
  on inquiry_requests (status, updated_at desc);

create index if not exists idx_inquiry_requests_email_hash_created
  on inquiry_requests (contact_email_hash, created_at desc);

create index if not exists idx_inquiry_requests_dedupe_created
  on inquiry_requests (dedupe_fingerprint, created_at desc);

create index if not exists idx_inquiry_requests_assignee_status
  on inquiry_requests (assignee_id, status);

create table if not exists structured_manual_quotes (
  id uuid primary key default gen_random_uuid(),
  quote_no text not null unique,
  inquiry_id uuid not null references inquiry_requests(id) on delete restrict,
  ticket_id uuid not null references tickets(id) on delete restrict,
  org_id uuid references organizations(id) on delete set null,
  status text not null default 'draft'
    check (status in (
      'draft',
      'in_review',
      'sent',
      'declined',
      'expired',
      'superseded',
      'withdrawn',
      'claimed'
    )),
  current_version int not null default 1 check (current_version >= 1),
  currency text not null default 'USD' check (currency in ('USD', 'CNY')),
  locale text not null default 'en-US' check (locale in ('en-US', 'zh-CN')),
  pricing_book_id uuid,
  pricing_book_version int,
  line_items jsonb not null default '[]'::jsonb,
  subtotal_cents int not null default 0 check (subtotal_cents >= 0),
  discount_cents int not null default 0 check (discount_cents >= 0),
  total_cents int not null default 0 check (total_cents >= 0),
  requires_manual_price_approval boolean not null default false,
  manual_price_justification text,
  scope_summary_en text not null default '',
  scope_summary_zh text not null default '',
  executable_capabilities jsonb not null default '[]'::jsonb,
  exclusions_en text not null default '',
  exclusions_zh text not null default '',
  turnaround_business_days int check (turnaround_business_days is null or turnaround_business_days >= 1),
  terms_conditions_en text not null default '',
  terms_conditions_zh text not null default '',
  internal_cost_note text,
  valid_until timestamptz,
  access_token_hash text unique,
  access_token_issued_at timestamptz,
  created_by uuid not null references users(id) on delete restrict,
  updated_by uuid not null references users(id) on delete restrict,
  submitted_by uuid references users(id) on delete set null,
  submitted_at timestamptz,
  approved_by uuid references users(id) on delete set null,
  approved_at timestamptz,
  sent_at timestamptz,
  declined_at timestamptz,
  declined_reason text,
  withdrawn_at timestamptz,
  withdrawn_reason text,
  superseded_by_quote_id uuid references structured_manual_quotes(id) on delete set null,
  revision int not null default 1 check (revision >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_structured_manual_quotes_inquiry_created
  on structured_manual_quotes (inquiry_id, created_at desc);

create index if not exists idx_structured_manual_quotes_status_valid
  on structured_manual_quotes (status, valid_until);

create unique index if not exists idx_structured_manual_quotes_one_sent_per_inquiry
  on structured_manual_quotes (inquiry_id)
  where status = 'sent';

create table if not exists structured_manual_quote_versions (
  id uuid primary key default gen_random_uuid(),
  quote_id uuid not null references structured_manual_quotes(id) on delete restrict,
  version int not null check (version >= 1),
  snapshot jsonb not null,
  snapshot_hash text not null,
  currency text not null,
  total_cents int not null check (total_cents >= 0),
  valid_until timestamptz not null,
  approved_by uuid not null references users(id) on delete restrict,
  sent_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (quote_id, version)
);

create or replace function prevent_structured_manual_quote_version_mutation()
returns trigger as $$
begin
  raise exception 'structured_manual_quote_versions is immutable and cannot be updated or deleted';
end;
$$ language plpgsql;

drop trigger if exists trg_structured_manual_quote_versions_immutable on structured_manual_quote_versions;
create trigger trg_structured_manual_quote_versions_immutable
  before update or delete on structured_manual_quote_versions
  for each row execute function prevent_structured_manual_quote_version_mutation();
