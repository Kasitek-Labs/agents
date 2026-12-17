-- Subject binding and temporary-mode switch for managed memory sessions (MEM-22).
alter table sessions add column if not exists memory_subject_type text;
alter table sessions add column if not exists memory_subject_id text;
alter table sessions add column if not exists memory_temporary boolean not null default false;
