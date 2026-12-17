-- Memory records, receipts and redacted activity (MEM-21).
create table if not exists memory_records (
  id text not null,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  store_id text not null references memory_stores(id) on delete cascade,
  subject_type text not null,
  subject_id text not null,
  category_id text not null,
  category_version integer not null check (category_version >= 1),
  key text not null,
  generation integer not null check (generation >= 1),
  revision integer not null check (revision >= 1),
  state text not null check (state in ('active', 'forgotten')),
  value jsonb,
  source jsonb not null,
  actor jsonb not null,
  recorded_at timestamptz not null,
  valid_from timestamptz not null,
  valid_to timestamptz,
  expires_at timestamptz not null,
  primary key (tenant_id, store_id, subject_type, subject_id, category_id, key),
  unique (tenant_id, id),
  constraint memory_records_environment_project_check
    check (environment_id is null or project_id is not null),
  constraint memory_records_store_fk
    foreign key (store_id) references memory_stores(id) on delete cascade
);
create index if not exists memory_records_scope
  on memory_records(tenant_id, project_id, environment_id, store_id, subject_type, subject_id, state, id);
create index if not exists memory_records_record
  on memory_records(tenant_id, id);

create table if not exists memory_receipts (
  tenant_id text not null references tenants(id) on delete cascade,
  store_id text not null,
  actor_principal_id text not null,
  operation_id text not null,
  kind text not null check (kind in ('remember', 'correct', 'forget')),
  digest text not null,
  record_id text not null,
  generation integer not null check (generation >= 1),
  revision integer not null check (revision >= 1),
  status text check (status is null or status in ('pending', 'complete', 'failed-retryable')),
  attempts integer not null default 0,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (tenant_id, store_id, actor_principal_id, operation_id)
);
create index if not exists memory_receipts_record
  on memory_receipts(tenant_id, store_id, record_id, kind, created_at desc);

create table if not exists memory_activity (
  id bigserial primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  store_id text not null,
  subject_type text,
  subject_id text,
  record_id text,
  category_id text,
  category_version integer,
  key text,
  operation text not null,
  outcome text not null,
  metadata jsonb not null default '{}'::jsonb,
  principal_id text,
  created_at timestamptz not null default now()
);
create index if not exists memory_activity_scope
  on memory_activity(tenant_id, project_id, environment_id, id desc);
create index if not exists memory_activity_subject
  on memory_activity(tenant_id, store_id, subject_type, subject_id, id desc);
