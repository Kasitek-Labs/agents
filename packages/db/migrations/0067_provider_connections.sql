-- Provider connections: named, tenant-owned instances of a model provider
-- preset. A tenant may hold several connections (including several for the
-- same preset), while a single default connection/model pair is selected
-- atomically. The legacy provider_credentials table remains the source for
-- the default-only compatibility API and is backfilled once below.

create table if not exists provider_connections (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  name text not null,
  preset_id text not null,
  protocol text not null,
  base_url text not null default '',
  settings jsonb not null default '{}'::jsonb,
  encrypted_api_key text,
  secret_ref_id text references secret_refs(id) on delete set null,
  credential_version integer not null default 1,
  status text not null default 'active' check (status in ('active', 'disabled')),
  legacy_managed boolean not null default false,
  review_reason text,
  version integer not null default 1,
  created_by_principal_id text,
  updated_by_principal_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists provider_connections_tenant_name
  on provider_connections (tenant_id, lower(name));
create index if not exists provider_connections_tenant_status
  on provider_connections (tenant_id, status, created_at);
create index if not exists provider_connections_tenant_preset
  on provider_connections (tenant_id, preset_id);

create table if not exists provider_default_bindings (
  tenant_id text primary key references tenants(id) on delete cascade,
  connection_id text not null references provider_connections(id) on delete restrict,
  model text not null check (btrim(model) <> ''),
  updated_by_principal_id text,
  updated_at timestamptz not null default now()
);

create index if not exists provider_default_bindings_connection
  on provider_default_bindings (connection_id);

-- Backfill each existing legacy credential row once. The deterministic id
-- keeps reruns idempotent; the legacy row is left in place for compatibility
-- with older code and restore fences.
insert into provider_connections(
  id, tenant_id, name, preset_id, protocol, base_url, settings,
  encrypted_api_key, credential_version, status, legacy_managed,
  review_reason, version, created_at, updated_at
)
select
  'pc_legacy_' || substr(md5(tenant_id), 1, 20),
  tenant_id,
  coalesce(
    nullif(btrim(case provider
      when 'openai' then 'OpenAI'
      when 'openai-responses' then 'OpenAI (Responses API)'
      when 'openrouter' then 'OpenRouter'
      when 'anthropic' then 'Anthropic'
      when 'google' then 'Google Gemini'
      when 'google-openai' then 'Google Gemini (OpenAI-compatible)'
      when 'deepseek' then 'DeepSeek'
      when 'opencode' then 'OpenCode Console'
      when 'opencode-responses' then 'OpenCode Console (Responses API)'
      when 'opencode-anthropic' then 'OpenCode Console (Anthropic Messages)'
      when 'opencode-google' then 'OpenCode Console (Google Gemini)'
      when 'opencode-go' then 'OpenCode Go'
      when 'opencode-go-responses' then 'OpenCode Go (Responses API)'
      when 'opencode-go-anthropic' then 'OpenCode Go (Anthropic Messages)'
      when 'opencode-go-google' then 'OpenCode Go (Google Gemini)'
      when 'groq' then 'Groq'
      when 'together' then 'Together AI'
      when 'fireworks' then 'Fireworks AI'
      when 'mistral' then 'Mistral AI'
      when 'xai' then 'xAI (Grok)'
      when 'perplexity' then 'Perplexity'
      when 'cerebras' then 'Cerebras'
      when 'sambanova' then 'SambaNova'
      when 'moonshot' then 'Moonshot AI (Kimi)'
      when 'qwen' then 'Alibaba DashScope (Qwen)'
      when 'zhipu' then 'Zhipu AI (GLM)'
      when 'minimax' then 'MiniMax'
      when 'nvidia' then 'NVIDIA NIM'
      when 'nebius' then 'Nebius AI Studio'
      when 'hyperbolic' then 'Hyperbolic'
      when 'azure-openai' then 'Azure OpenAI'
      when 'ollama' then 'Ollama (Local)'
      when 'vllm' then 'vLLM (Local)'
      when 'lmstudio' then 'LM Studio (Local)'
      when 'litellm' then 'LiteLLM Proxy'
      when 'custom' then 'Custom OpenAI-compatible'
      else initcap(replace(provider, '-', ' '))
    end), ''),
    'Default connection'
  ),
  provider,
  case
    when provider in ('anthropic', 'opencode-anthropic', 'opencode-go-anthropic') then 'anthropic-messages'
    when provider in ('google', 'opencode-google', 'opencode-go-google') then 'google-gemini'
    when provider in ('openai-responses', 'opencode-responses', 'opencode-go-responses') then 'openai-responses'
    else 'openai-chat'
  end,
  coalesce(base_url, ''),
  '{}'::jsonb,
  encrypted_api_key,
  1,
  'active',
  true,
  case
    when provider = 'openai' and base_url is not null and base_url <> ''
      and base_url not like 'https://api.openai.com/%'
      then 'ambiguous_custom_mapping'
    else null
  end,
  1,
  created_at,
  updated_at
from provider_credentials
on conflict (id) do nothing;

-- Preserve the existing default model when present; never invent one.
insert into provider_default_bindings(tenant_id, connection_id, model, updated_at)
select
  p.tenant_id,
  'pc_legacy_' || substr(md5(p.tenant_id), 1, 20),
  btrim(p.model),
  p.updated_at
from provider_credentials p
where p.model is not null
  and btrim(p.model) <> ''
  and exists (
    select 1 from provider_connections pc
    where pc.id = 'pc_legacy_' || substr(md5(p.tenant_id), 1, 20)
      and pc.tenant_id = p.tenant_id
  )
on conflict (tenant_id) do nothing;
