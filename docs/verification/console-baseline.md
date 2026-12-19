> **Superseded 2026-12-19:** The bundled server console and `@kasitek/agents-ui` package were retired; the Nexus screens moved to the hosted frontend in `kastek/products/cloud/web`. This document is retained as historical design/implementation evidence. See [UI retirement](ui-retirement.md).

# Console baseline and regression budgets (#126 Phase 0)

> Measured 2026-12-17 against `origin/main` `a81b6b3` and the standalone React prototype in `apps/console` (fixtures only). Reproduce with `apps/console/scripts/measure-baseline.cjs`. This is a local headless baseline, not a production or hosted qualification.

## Procedure

1. Build the prototype bundle:
   ```bash
   pnpm --dir apps/console build
   ```
2. Serve the built bundle locally (no backend required; fixtures are in-app):
   ```bash
   pnpm --dir apps/console preview --host 127.0.0.1 --port 4173
   ```
3. Run the checked-in measurement script with the repository's Playwright install:
   ```bash
   NODE_PATH=<repo>/node_modules node apps/console/scripts/measure-baseline.cjs http://127.0.0.1:4173
   ```
   The script emits JSON with legacy/prototype asset sizes (raw and gzip bytes), five cold-Agents-directory runs in fresh browser contexts, request counts and transfer sizes, and the large-list fixture measurements. `MEASURE_ITERATIONS` overrides the default five cold runs.
4. Environment used for the values below: Linux, Chromium headless via Playwright 1.65.2, viewport 1440×1000, light theme, local preview over `127.0.0.1` (no network throttling), 2026-12-17.

### Reproducible fixtures

- **Populated** (`fixtures` select = Populated): five agents (Growth-created, Console-created, API-created), two projects (Growth, Support), one ungrouped agent, four applications (two expired credentials), two pending approvals, runs including failed `run_8492`, API keys, webhook endpoints/deliveries, providers, team.
- **Empty** (fixtures = Empty): tests first-run onboarding and every empty state without changing route code.
- **Large · 250** (fixtures = Large · 250): `largeAgents` in `apps/console/src/data/fixtures.ts` deterministically generates 250 agents from the same schema (100 Growth, 100 Support, 50 ungrouped). Used for list/search/filter timing.
- **Streaming fixture**: deferred until the Phase 3 transport exists (see below). Nothing in this phase claims streaming performance.

## Initial asset sizes

| Surface | File | Raw bytes | Gzip bytes |
| --- | --- | ---: | ---: |
| Legacy | `ui/index.html` | 132,154 | 22,912 |
| Legacy | `ui/app.js` | 631,699 | 128,333 |
| Legacy | `ui/styles.css` | 91,051 | 15,996 |
| Legacy | `ui/vendor/purify.min.js` | 31,296 | 12,489 |
| Legacy | `ui/vendor/marked.umd.js` | 57,464 | 17,597 |
| **Legacy total** | | **943,664** | **197,327** |
| Prototype | `apps/console/dist/index.html` | 477 | 308 |
| Prototype | `apps/console/dist/assets/index-Br_t45Bf.js` | 422,025 | 116,216 |
| Prototype | `apps/console/dist/assets/index-DE9XhihM.css` | 28,832 | 6,040 |
| **Prototype total** | | **451,334** | **122,564** |

Notes:

- Legacy raw sizes are current `ui/` files at `a81b6b3`; gzip is computed by the script for comparison. Legacy vendor scripts are deferred globals; the React prototype bundles its dependencies and source maps are excluded from transfer totals.
- Prototype is a single eager JS chunk containing all prototype screens. Phase 2/6 should split routes/heavy screens to improve the initial chunk further; budgets below guard the current baseline in the meantime.
- No external fonts, CDN scripts or analytics are loaded by the prototype.

## Initial request counts and first usable directory

The prototype renders `/ui/#/agents` from three static requests: document, one JS chunk, one CSS file. No API calls occur in fixture mode.

| Run (fresh browser context) | First usable directory (ms, inline MutationObserver: `h1` + first agent row) | `loadEventEnd` (ms, in-page) | Static requests |
| --- | ---: | ---: | ---: |
| 1 | 119 | 88 | 3 |
| 2 | 107 | 80 | 3 |
| 3 | 116 | 86 | 3 |
| 4 | 122 | 88 | 3 |
| 5 | 110 | 81 | 3 |
| **Median** | **116** | **86** | **3** |

Resource transfer observed in Chromium: JS `transferSize` 116,516 bytes (decoded 422,025), CSS 6,340 bytes (decoded 28,832), plus the document. Headless timings are sensitive to shared workstation load: repeated runs on the same build observed cold usable medians from 76 ms to 219 ms (and 250-row large-fixture renders from 97 ms to 371 ms). Always compare medians from the same procedure on the same machine; budgets below are set above the slowest observed run.

Legacy static subresources: five initial static requests (`index.html`, `styles.css`, `app.js`, two vendor scripts) from `ui/index.html`, plus authenticated `/ui/api`/stream requests after boot. Legacy runtime first-directory timing and API request counts require a live server session and are **not yet measured**; capture them with the same Playwright procedure during Phase 2/3 qualification before cutover.

## Large-list fixture behavior (250 agents)

Measured once per script run by switching fixture mode to **Large · 250** and interacting in the same page. Times include Playwright command overhead and are directional baselines, not microbenchmarks.

| Operation | Result | Time |
| --- | --- | ---: |
| Render full 250-agent directory | 250 rows | 199 ms |
| Search to one result (`Campaign Strategist 216`) | 1 row | 61 ms |
| Filter project pill Growth | 100 rows | 181 ms |

The directory currently renders all matching rows without virtualization. Re-measure after adding pagination/lazy rendering; keep typed fixture 250 reproducible. Repeated runs varied from 97–371 ms for the full render, 100–365 ms for the project filter and 42–130 ms for search on the shared workstation.

## Streaming performance

Status: **not yet measured** — the prototype's Playground conversation is a local fixture simulation and the shared stream abstraction/transport lands in Phase 3. No number is claimed here.

Procedure once transport exists (and for legacy comparison before cutover):

1. Replay a deterministic 500-event fixture stream at a 20 ms cadence through the shared stream abstraction into the Playground/run timeline fixture page.
2. Record event-to-paint latency for each event (p50/p95) and confirm rendering stays responsive.
3. Force a disconnect mid-stream, reconnect with the saved cursor, and verify recovered events are rendered once (0 duplicates, 0 missed events).
4. Record the same procedure on the legacy UI/backend fixture if still reachable; otherwise record "not measured — legacy path retired/blocked" rather than inventing a comparison.

Streaming regression budgets: **p95 event-to-paint ≤ 150 ms**, **0 duplicate rendered events after reconnect**, **0 missed events after reconnect**.

## Regression budgets for the first PR and follow-ups

Enforced on the procedure above; a regression beyond budget blocks merge unless the PR records an explicit temporary exception and a tracking item.

| Metric | Initial baseline | Budget |
| --- | ---: | ---: |
| Prototype initial JS (gzip) | 116,216 B | ≤ 150,000 B |
| Prototype initial CSS (gzip) | 6,040 B | ≤ 15,000 B |
| Prototype initial static requests for Agents | 3 | ≤ 3 |
| External origins on first load | 0 | 0 |
| First usable directory, local headless median | 116 ms (range 76–219) | ≤ 300 ms |
| Large fixture 250-row render | 199 ms (range 97–371) | ≤ 600 ms |
| Large fixture search to one result | 61 ms (range 42–130) | ≤ 250 ms |
| Large fixture project filter to 100 rows | 181 ms (range 100–365) | ≤ 600 ms |
| Streaming p95 event-to-paint | not measured yet | ≤ 150 ms |
| Duplicate/missed events after reconnect | not measured yet | 0 / 0 |

Legacy asset comparison target for cutover: initial JS+CSS+vendor transfer no larger than legacy gzip equivalent (197,327 B) and zero extra round trips for critical assets. Current prototype is already below that (122,564 B gzip, 3 requests); Phase 2 will confirm real server compression/caching and Phase 6 will re-measure on production-like hardware.

## Phase 6 comparison — integrated production build (2026-12-17)

After root integration and route-level lazy loading (`React.lazy` for non-core screens), the default React build serves from Fastify `/ui` with authentication and real data requests.

| Asset | Raw bytes | Gzip bytes |
| --- | ---: | ---: |
| `dist/index.html` | 786 | 493 |
| `assets/index-*.js` (initial) | 364,223 | 107,655 |
| `assets/index-*.css` (initial) | 29,615 | 6,185 |
| **Initial total** | **394,624** | **114,333** |
| Lazy route chunks (8 chunks, loaded on demand) | 323,092 | 78,356 |
| **All console assets** | **717,716** | **192,689** |

- Initial JS gzip fell from the Phase 1 116,216 B single bundle to 107,655 B plus on-demand route chunks (`ApprovalsScreen` 5,473 B, `ApplicationsScreen` 11,766 B, `ResourceScreens` 30,366 B, `ActivityScreen` 6,864 B, `SettingsScreen` 12,708 B, `DevelopersScreen` 10,499 B, plus two shared helper chunks).
- Both initial JS (107,655 B ≤ 150,000 B) and CSS (6,185 B ≤ 15,000 B) remain within the Phase 0 budgets; initial total gzip (114,333 B) is 42% below the retired legacy console static baseline (197,327 B).
- Live authenticated directory cold load (local Fastify + Chromium, fresh contexts, open-registration operator with empty workspace, 5 runs): first usable directory = 165, 147, 141, 149, 139 ms → **median 147 ms**; `loadEventEnd` 43–53 ms; 17 requests (document, hashed JS/CSS, `/ui/auth/config`, `/ui/session`, `/v1/auth/me`, and 11 workspace data calls). This is within the ≤ 300 ms budget, though the authenticated app naturally performs more requests than the fixture prototype. Further reducing bootstrap calls (load per-screen lists on demand instead of on sign-in) is a follow-up optimization if budgets tighten.
- Run inspector establishes the shared stream with up to 3 reconnects, Last-Event-ID resume, cross-reconnect ID dedupe and 401 revocation stop; stream unit test covers chunk splitting, replay dedupe and cancellation.
- Re-run the Phase 0 procedure against the fixture build (`VITE_CONSOLE_FIXTURES=1 pnpm run build:console`) to compare 250-agent directory timings; live 250-agent behavior is bounded by server pagination/keyset inventory (limit=200 in this console slice).


Legacy `ui/` assets referenced in the Phase 0 baseline table were purged in Phase 6; the final build contains only `apps/console/dist`.
