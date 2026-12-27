-- Cloud-initiated smooth server enrollment columns on nexus_pairings.
--
-- Stores only the opaque Cloud enrollment UUID and the SHA-256 hex hash of the
-- short-lived enrollment token (nxe_...). Plaintext enrollment tokens are never
-- persisted.

alter table nexus_pairings
  add column if not exists enrollment_id text,
  add column if not exists enrollment_token_hash text;

create unique index if not exists nexus_pairings_enrollment_id_unique
  on nexus_pairings(enrollment_id)
  where enrollment_id is not null;

create index if not exists nexus_pairings_enrollment_token_hash
  on nexus_pairings(enrollment_token_hash)
  where enrollment_token_hash is not null;
