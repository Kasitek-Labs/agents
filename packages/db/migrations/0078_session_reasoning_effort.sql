-- Per-chat reasoning effort selected from the shared model picker.
-- Null means the provider/model default (automatic).

alter table sessions add column if not exists reasoning_effort text;
