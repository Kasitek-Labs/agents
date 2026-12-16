-- Tool-effect reconciliation state and audited operator resolution (AGT-37).
alter table tool_effects
  add column if not exists contract text;
alter table tool_effects
  add column if not exists provider_key text;
alter table tool_effects
  add column if not exists receipt jsonb;
alter table tool_effects
  add column if not exists reconciliation_state text;
alter table tool_effects
  add column if not exists resolution_note text;
alter table tool_effects
  add column if not exists resolved_by text;
alter table tool_effects
  add column if not exists resolved_at timestamptz;
create index if not exists tool_effects_unknown
  on tool_effects(tenant_id, status, updated_at)
  where status = 'unknown';
