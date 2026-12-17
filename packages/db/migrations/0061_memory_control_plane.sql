-- Memory control plane (MEM-20): registered logical stores, immutable category
-- versions and reusable agent bindings. Secrets are referenced by id only;
-- exports carry logical references, never credentials.
create table if not exists memory_stores (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  name text not null,
  kind text not null check (kind in ('in-memory', 'sqlite', 'postgres', 'pgvector')),
  modes text[] not null default array['exact', 'lexical']::text[],
  durability text not null check (durability in ('none', 'file', 'database')),
  embedding jsonb,
  secret_ref_id text references secret_refs(id) on delete set null,
  status text not null default 'active' check (status in ('active', 'disabled')),
  revision integer not null default 1,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint memory_stores_environment_project_check
    check (environment_id is null or project_id is not null),
  constraint memory_stores_project_tenant_fk
    foreign key (project_id, tenant_id) references projects(id, tenant_id) on delete cascade,
  constraint memory_stores_environment_tenant_fk
    foreign key (environment_id, project_id, tenant_id)
    references environments(id, project_id, tenant_id) on delete cascade
);
create unique index if not exists memory_stores_scope_name
  on memory_stores(tenant_id, coalesce(project_id, ''), coalesce(environment_id, ''), name);
create index if not exists memory_stores_tenant on memory_stores(tenant_id, created_at, id);
create index if not exists memory_stores_scope
  on memory_stores(tenant_id, project_id, environment_id);

create table if not exists memory_categories (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  category_id text not null,
  version integer not null check (version >= 1),
  schema jsonb not null,
  subjects text[] not null,
  keys jsonb not null,
  retention_days double precision not null check (retention_days > 0),
  recall jsonb not null,
  searchable_fields jsonb not null default '{}'::jsonb,
  digest text not null,
  status text not null default 'published' check (status in ('published', 'archived')),
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  unique (tenant_id, category_id, version),
  unique (tenant_id, digest)
);
create index if not exists memory_categories_tenant
  on memory_categories(tenant_id, category_id, version desc);

create table if not exists memory_bindings (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  name text not null,
  store_id text not null references memory_stores(id) on delete restrict,
  categories jsonb not null default '[]'::jsonb,
  allowed_modes text[] not null default array['exact', 'lexical']::text[],
  default_mode text not null default 'lexical',
  outage text not null default 'fail' check (outage in ('fail', 'omit')),
  required boolean not null default true,
  allow_remote_query_text boolean not null default false,
  limits jsonb not null default '{}'::jsonb,
  status text not null default 'active' check (status in ('active', 'archived')),
  revision integer not null default 1,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint memory_bindings_environment_project_check
    check (environment_id is null or project_id is not null),
  constraint memory_bindings_project_tenant_fk
    foreign key (project_id, tenant_id) references projects(id, tenant_id) on delete cascade,
  constraint memory_bindings_environment_tenant_fk
    foreign key (environment_id, project_id, tenant_id)
    references environments(id, project_id, tenant_id) on delete cascade
);
create unique index if not exists memory_bindings_scope_name
  on memory_bindings(tenant_id, coalesce(project_id, ''), coalesce(environment_id, ''), name);
create index if not exists memory_bindings_tenant on memory_bindings(tenant_id, created_at, id);
create index if not exists memory_bindings_scope
  on memory_bindings(tenant_id, project_id, environment_id);
