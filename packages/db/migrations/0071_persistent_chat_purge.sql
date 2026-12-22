-- Scoped index for the chat hard-purge retention job. Only soft-deleted
-- sessions are indexed; active chat history keeps its existing partial
-- indexes unchanged.
create index if not exists sessions_chat_deleted
  on sessions (deleted_at, tenant_id, session_id)
  where deleted_at is not null;
