-- Scoped developer API keys (AGT-49): a key may carry its own grant set that
-- overrides the principal's grants for that credential only. Null inherits
-- the principal grants; an explicit empty array means no grants.
alter table api_keys add column if not exists grants jsonb;
