# Releasing KasiTek Agents

This page covers release preparation, validation, dry runs, publication, and retries. Release versions are selected in the release change; this process does not prescribe a version bump.

## Workflow jobs and triggers

| Workflow / job | Runs on | Purpose |
| --- | --- | --- |
| `ci.yml` / `release-metadata` | Pull requests, pushes to `main`, manual CI | Runs release-validation script tests and checks current package/changelog metadata. No dependency installation or release smoke tests. |
| `ci.yml` / `test` | Pull requests, pushes to `main`, manual CI | Verifies server build, vendored Runtime/Memory integrity (`check:memory-boundaries`), lint/typecheck/OpenAPI freshness, migrations, Compose config, database-backed tests, and the Execution checkout's server build/tests. |
| `ci.yml` / `clean-install` | Pull requests, pushes to `main`, manual CI | Verifies SDK tests and the clean-install reference smoke twice from clean schemas. |
| `ci.yml` / `engine-mode` | Pull requests, pushes to `main`, manual CI | Verifies Execution engine-mode integration against a built Execution server binary. |
| `release.yml` / `preflight` | Tag push `v*` or manual dispatch | Validates tag, server/SDK versions, dated changelog, upgrade notes when migrations or pinned Runtime/Memory versions changed, and that the tag points at HEAD. Reports validated source identity. |
| `release.yml` / `verify-*` | Release only, conditionally | Reuses successful existing CI jobs for the exact release commit. Runs only the missing required job once if no exact-commit result exists. A failed or pending exact-commit CI result blocks publication instead of rerunning or reusing another commit. |
| `release.yml` / `package-sdk` | Release only (including dry runs) | Builds the SDK once, packs the tarball, verifies archive contents and an external install/import outside the checkout, writes `SHA256SUMS.txt`, and uploads `agents-sdk-tarball` (retention 14 days). |
| `release.yml` / `docker` | Release only when publishing | Retains the existing container build, push, tag metadata, exact source/version labels/args, and build-provenance attestation. Exposes the image digest to release notes. |
| `release.yml` / `publish-npm` | Release only when publishing | Downloads the verified `agents-sdk-tarball` and publishes that tarball with provenance; fails clearly if `NPM_TOKEN` (`NODE_AUTH_TOKEN`) is missing or registry state cannot be confirmed. |
| `release.yml` / `github-release` | Release only when publishing | Downloads the verified SDK tarball, renders changelog plus release metadata (source commit, versions, container digest, bundled Runtime/Memory, supported Execution), and creates the GitHub Release after SDK and container publication. |

All release jobs have finite timeouts. Normal PR checks remain lightweight; release installation and packed-artifact smoke checks run only in the release workflow.

## Prepare a release

1. Update the server version in `package.json` and the SDK version in `sdk/typescript/package.json` according to [Versioning policy](../versioning.md).
2. Add `## [X.Y.Z] - YYYY-MM-DD` to `CHANGELOG.md` with concise release notes. Add `### Upgrade notes` when migrations, bundled Runtime/Memory pins, or compatibility behavior change, including backup/restore or deployment steps.
3. If Runtime or Memory tarballs change, update the pins and integrity data checked by `pnpm check:memory-boundaries`.
4. Merge the release change to `main` and wait for CI on that exact commit to pass.
5. Create and push the tag `vX.Y.Z` pointing at that commit. Do not move or reuse release tags.

## Validate and rehearse without publishing

Local metadata validation (source-tag check is skipped only for this local pre-publication rehearsal):

```bash
node scripts/release/validate-release.mjs --tag vX.Y.Z --skip-source-check
node --test scripts/release/release-scripts.test.mjs
```

Packed SDK rehearsal without registry writes:

```bash
cd sdk/typescript && pnpm install --frozen-lockfile --ignore-workspace && pnpm build && cd ../..
node scripts/release/pack-sdk.mjs --root . --out-dir release-artifacts
```

The pack script writes `release-artifacts/<sdk>.tgz` and `release-artifacts/SHA256SUMS.txt`, checks required archive files, and installs/imports the tarball in a temporary directory outside the checkout.

Manual GitHub Actions rehearsal identifies the tagged source, validates metadata, reuses exact-commit CI or runs missing checks once, and uploads the verified SDK artifact without publishing:

```bash
gh workflow run release.yml -f tag=vX.Y.Z -f publish=false
```

`publish=false` is the default for manual dispatch. No npm, GitHub Release, or container publication jobs run. Tag pushes always publish.

## Publication and retries

- **Tag push** (`v*`) publishes after preflight and verification. **Manual dispatch** only publishes when `publish=true`; `preflight` checks out the supplied tag and verifies it points at HEAD.
- Missing/failed required CI for the exact release commit blocks publication. A missing result may be run once by the release workflow; a failed or still-running result must be handled in CI by rerunning that workflow on the same commit (or releasing a new commit/version).
- Retry an ordinary failed job with **Re-run failed jobs** in the same workflow run (`gh run rerun <run-id> --failed`). Successful preflight/package jobs and verified artifacts are reused.
- `publish-npm` verifies the packed tarball's package name/version, computes its SHA512 integrity, and queries npm metadata (`name`, `version`, `dist.integrity`) first. An existing version is skipped only when package metadata and `dist.integrity` exactly match the verified tarball; a confirmed missing version (`E404`) publishes that exact tarball; mismatch, missing integrity, malformed metadata, and registry/auth/network errors fail instead of skipping. If a publish conflict (`EPUBLISHCONFLICT`) occurs, the post-conflict lookup must also confirm matching metadata and tarball integrity before retrying as a skip. The same verified tarball is attached to the GitHub Release. Released package versions and tags are never overwritten or moved.
- If `NPM_TOKEN` is missing, `publish-npm` fails with an actionable message. Configure the repository secret and rerun only the failed publication job.
- Container publication uses the verified source commit and version. Its digest is recorded in the GitHub Release notes with build provenance.
