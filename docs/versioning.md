# Versioning policy

- Releases use annotated or lightweight Git tags in the form `vMAJOR.MINOR.PATCH` with no prerelease suffix. The tag version must match the root `package.json` server version, and the tag must point at the commit being released.
- The server package and `@kasitek/agents-client` are versioned separately and may use different patch versions when the compatibility rule below allows it.
  - Before `1.0.0`, the SDK's `major.minor` must match the server's `major.minor`; the SDK patch may be older than the server patch but never newer.
  - From `1.0.0`, the SDK major must match the server major; the SDK may be older than the server but never newer.
  - The public API contract remains additive-first under `/v1`; breaking changes require `/v2` (see [API versioning](api-versioning.md)).
- Every release adds a dated `CHANGELOG.md` entry (`## [X.Y.Z] - YYYY-MM-DD`) with release notes. Add a brief `### Upgrade notes` section whenever database migrations, bundled Runtime/Memory pins, or compatibility behavior change.
- Database migrations are forward-only; rollback is restore-from-backup unless a reversible migration is explicitly documented. Back up before applying a release that adds migrations.
- Bundled `@kasitek/runtime` and `@kasitek/memory` tarballs are pinned in `package.json` and verified by `pnpm check:memory-boundaries`; release notes record their exact versions.
- Supported Execution engine: Kasitek Execution `0.1.x` using engine protocol v1 (`x-engine-api-version: 1`). The release workflow validates the supported server/Execution integration checks against the exact release commit and records this relationship in release notes.

See [Releasing](operations/releasing.md) for the validation, dry-run, publication, and retry procedure.
