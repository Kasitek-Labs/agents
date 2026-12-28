alter table http_connections
  add column if not exists auth_type text not null default 'none'
    check (auth_type in ('none', 'bearer', 'api_key', 'basic', 'custom_headers'));
alter table http_connections
  add column if not exists auth_config jsonb not null default '{}';
alter table http_connections
  add column if not exists encrypted_secret text;
alter table http_connections
  add column if not exists test_proof text not null default 'none'
    check (test_proof in ('none', 'reachability', 'authenticated'));
alter table http_connections alter column health_path drop not null;
alter table http_connections alter column health_path drop default;
update http_connections
  set auth_type = 'bearer'
  where auth_secret_ref_id is not null and auth_type = 'none';
