-- Document retention (AGT-59): set a per-document expiry so retrieval and
-- artifact delivery stop serving the document once the retention date passes.
-- Null means no expiry. Clearing the date restores access.
alter table knowledge_documents add column if not exists expires_at timestamptz;
