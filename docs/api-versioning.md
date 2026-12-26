# API versioning and compatibility

- Public routes live under `/v1`.
- Additive changes (new optional fields/routes) may ship in `/v1`.
- Breaking changes require `/v2`.
- Deprecated routes/fields get `Deprecation` and `Sunset` response headers and at least one minor release of overlap.
- The committed OpenAPI spec is the contract; CI regenerates it and fails on drift.
- SDK versions track the server API major version; see [Versioning policy](versioning.md) for the exact pre-1.0 `major.minor` and independent-patch relationship.
- Error codes and response shapes are part of the contract; tests cover auth and not-found errors.
