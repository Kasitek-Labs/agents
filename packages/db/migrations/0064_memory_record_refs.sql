-- Agents-owned subject index for records stored in @kasitek/memory (MEM-21A).
-- Record values, revisions, receipts and deletion fences live only in the
-- Memory adapters. This table keeps the immutable subject/category binding
-- needed to construct a subject-bound Memory client for by-id operations.
create table if not exists memory_record_refs (
  tenant_id text not null references tenants(id) on delete cascade,
  record_id text not null,
  project_id text,
  environment_id text,
  store_id text not null references memory_stores(id) on delete cascade,
  subject_type text not null,
  subject_id text not null,
  category_id text not null,
  category_version integer not null check (category_version >= 1),
  key text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, record_id),
  constraint memory_record_refs_environment_project_check
    check (environment_id is null or project_id is not null)
);
create index if not exists memory_record_refs_subject
  on memory_record_refs(tenant_id, project_id, environment_id, store_id, subject_type, subject_id);
create index if not exists memory_record_refs_category
  on memory_record_refs(tenant_id, store_id, category_id);
