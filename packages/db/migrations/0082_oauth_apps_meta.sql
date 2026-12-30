-- Meta OAuth app metadata and channel OAuth app binding.
--
-- Extends mcp_oauth_apps so channel-facing OAuth families (Meta) can store
-- non-secret app config (such as WhatsApp Embedded Signup Config ID) and a
-- hashed app-level webhook verify token.
-- Extends agent_channels so channels created via Embedded Signup or app-level
-- OAuth record which Meta app owns their webhook signature and routing.

alter table mcp_oauth_apps
  add column if not exists config_json jsonb not null default '{}'::jsonb
    check (jsonb_typeof(config_json) = 'object'),
  add column if not exists webhook_secret_hash text;

alter table agent_channels
  add column if not exists oauth_app_source text
    check (oauth_app_source is null or oauth_app_source in ('deployment', 'workspace'));

create unique index if not exists agent_channels_meta_deployment_whatsapp_unique
  on agent_channels ((config_json->'routing'->>'phoneNumberId'))
  where kind = 'whatsapp'
    and oauth_app_source = 'deployment'
    and (config_json->'routing'->>'phoneNumberId') is not null;

create unique index if not exists agent_channels_meta_workspace_whatsapp_unique
  on agent_channels (tenant_id, (config_json->'routing'->>'phoneNumberId'))
  where kind = 'whatsapp'
    and oauth_app_source = 'workspace'
    and (config_json->'routing'->>'phoneNumberId') is not null;
