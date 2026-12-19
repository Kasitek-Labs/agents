> **Superseded 2026-12-19:** The bundled server console and `@kasitek/agents-ui` package were retired; the Nexus screens moved to the hosted frontend in `kastek/products/cloud/web`. This document is retained as historical design/implementation evidence. See [UI retirement](ui-retirement.md).

# React console design decisions and prototype review (#126 Phase 1)

> Status: prototype selected for product review · 2026-12-17 · Fixture data only, no production calls or business writes · Package: `apps/console` (React 19, Vite 6, TypeScript 5.9) · Issue #126.

This record captures the clickable six-screen prototype, its selected patterns and the implementation substitutions that carry into the foundation PR. It is the design decision record for Phase 1; product review feedback should be appended here before patterns are propagated into Phase 4–6 slices. Real API wiring is blocked by the #124/#125 readiness items in [`console-migration-matrix.md`](console-migration-matrix.md#contract-gaps).

## Product constraints applied

- **Agents is home.** The prototype starts on `/agents`; first-use empty state gives three steps (provider, create, test/deploy). No generic metrics landing page.
- **One workspace, one inventory.** Console, API and Growth-created agents share one table, IDs and actions. Projects (`Growth`, `Support`) and `Ungrouped` are filters only. No environment selector exists anywhere.
- **Draft and Live belong to each agent.** Editing autosaves to a draft badge; only an explicit reviewed Deploy changes Live; Versions keeps evidence and rollback. Agents are independent (deploying or rolling back one leaves others unchanged).
- **Context follows the page.** No global agent selector, global Configure/New chat/run controls. Agent tabs carry Overview, Playground, Configure, Activity and Versions; workspace pages carry their own context.
- **Simple paths, complete capabilities.** Primary flows are obvious; technical payloads, diagnostics, raw definitions and test events live behind disclosure (`<details>`, drawers, advanced editors in later slices).
- **No real writes or hosted claims.** Every object is typed fixture data. Deployment, rollback, credential reconnect, approval decisions, key/webhook creation, replay and password change update local prototype state only. Fixture mode selector exposes Populated, Empty and Large (250 deterministic agents).

## Six reference screens

| Reference screen | Prototype route | Demonstrated in the prototype |
| --- | --- | --- |
| **Agents directory** | `#/agents` | Search across name/instructions/tools/project; All / Growth / Support / Ungrouped filters; Growth-, API- and Console-created attribution; state badges (Live v4, Live v4 · draft changes, Draft only, Blocked), pending change count and blocker icon; timestamps; New agent dialog with optional project → draft overview; first-run empty state with three steps; large 250-agent fixture. |
| **Agent configuration + Playground** | `#/agents/:id/overview`, `.../playground`, `.../configure`, `.../versions` | Overview state (Live, draft candidate, blocker, pending diff, recent activity, connected applications). Configure autosaves with Saving/Saved badge and read-only member state. Playground defaults to Draft v5 with explicit sandbox banner, Draft/Live target switch, simulated tool trace, chips and message composer; live inspection explains it does not edit drafts. Versions lists immutable versions, evidence and rollback confirmation. Deploy review dialog shows candidate, diff, evidence, blockers, impact and disabled confirm when blocked. |
| **Activity and run inspector** | `#/activity`, `#/activity/:runId`, `#/operations` | Status/agent filters persisted in session storage for back navigation; failed run `run_8492`; readable summary; timeline with approval wait and skipped retry; explicit redacted tool-call JSON; recovery card linking to the expired Google Workspace application; retry disabled until reconnect then queued once; copyable redacted details; Operations tab with health, dead jobs, incidents and correlation lookup. |
| **Applications** | `#/applications`, `#/applications/:id` | Shared application list with credential badges, used-by counts and Needs attention filter; detail shows permissions, managed credential, agents using it and change-impact preview; Reconnect/Rotate credential dialog chooses method, validates token with show/hide eye control, previews affected agents, and resolves the Appointment Recovery deploy blocker after Field Manager reconnect; Connect application catalog dialog. |
| **Developers** | `#/developers/quickstart`, `.../api-keys`, `.../webhooks`, `.../documentation` | Quickstart steps from scoped key → SDK install (`@kasitek/agents-client`) → first request → test/deploy; API key creation with label, project scope, least-privilege grants and one-time reveal panel that removes the secret from the DOM on dismiss; revoke confirmation. Webhooks separated into Endpoints and Delivery logs; Add endpoint asks only URL/events/optional description and derives the display name; signing secret reveal-once; collapsed endpoint diagnostics; delivery drawer with redacted preview, replay confirmation warning of duplicate effects and audit evidence; in-console docs. |
| **Settings** | `#/settings/account`, `.../team`, `.../providers`, `.../governance`, `.../system` | Account & security: password form with current/new/confirm show-hide eye toggles, #124-aligned validation messages, loading (Changing password…), inline error/success revocation feedback (`revokedSessions`/`revokedLoginKeys`), active sessions with revoke, and an API-key-only preview state that replaces the form with an explanation. Team invite dialog + pending invitation. Providers connect/replace key with eye toggle and masked suffix only. Governance owner/member role-sensitive policy toggles with explanation. System diagnostics collapsed on demand, owner-only, plus Operations link. |

## Selected patterns

### Navigation and layout

- Persistent, collapsible left sidebar with brand, static workspace identity (`KasiTek Labs · Self-hosted workspace`), task groups and account chip:
  - Workspace: **Agents**, **Approvals** (pending count badge).
  - Resources: **Applications**, **Knowledge**, **Workflows**.
  - Observability: **Activity**, **Evaluations**, **Usage**.
  - Developers: **Quickstart**, **API keys**, **Webhooks**, **Documentation**.
  - Footer: **Settings** + account chip.
- Top bar: command/search trigger (`Cmd/Ctrl+K`), prototype fixture/role switches (removed before production), theme toggle. On ≤880 px sidebar becomes an overlay drawer and search becomes a 34 px icon button.
- Page header pattern: compact breadcrumbs (detail pages only), single `h1`, one-sentence subtitle, right-aligned action cluster with one primary action.
- Agent workspace uses tab navigation (Overview / Playground / Configure / Activity / Versions) with shareable detail routes. Configuration edits autosave to Draft; deploying happens from header/overview through a review dialog; rollback happens from Versions with confirmation.
- Back context: Activity status/agent filters are stored in session storage; browser back from run inspector restores the filtered list. Hubs use dedicated routes (`/agents`, `/activity/:runId`, `/applications/:id`) rather than unsaved transient panels.

### Creation, inspection, confirmation

- **Dialogs** for short creation/confirmation: New agent, Connect application, Add endpoint, Create API key, Invite member, Provider key, Credential reconnect/rotate, Deploy review, Rollback, Replay confirm, Approval confirm.
- **Drawer** for delivery inspection, with a redacted payload preview and replay path; more complex inspections use full pages (run inspector, application detail).
- **Confirmations explain impact** before irreversible/outward-facing actions: deploy affects only this agent and keeps old version for rollback; rollback keeps existing conversations pinned; revoke key fails requests immediately; replay warns of duplicate effect and audit record; approval decision is final; password change signs out other sessions/login keys.
- **Success only after state change**: toast plus persistent badge/callout change (e.g., Live v5 badge after deploy, Connected badge after credential reconnect, Replayed status after replay). Secrets never persist in the DOM after dismissal.

### Terminology

| Use | Do not use in primary UI |
| --- | --- |
| Agent | Generic bot/assistant/workspace item |
| Project (optional group) | Environment, tenant, scope, workspace selector |
| Draft / Live | Staging/production environment for agents |
| Playground | Global chat / “No agent” test chat |
| Application | Credential/tool/MCP integration dump |
| Approval | Inbox item (as a separate destination) |
| Human input / Workflow step (badges inside Approvals) | Two different inbox pages |

### Visual system

- Restrained neutral surfaces with one accent (deep teal light `#0d6b5c`; mint dark `#49b49f`), line icons (Lucide), 4/8 px spacing rhythm, 10–14 px radii, subtle borders and shadows. No gradients, decorative charts or invented dashboard metrics.
- Light and dark themes use semantic custom properties for surfaces, text, borders, accent, status and shadows (`apps/console/src/styles/app.css`); theme persists in `localStorage` and otherwise follows `prefers-color-scheme`.
- Status uses color **plus** text and/or icon (Live, Draft only, Blocked with triangle, Connected/Expired, Failed/Completed). Pending counts use a numeric badge with accessible label.
- Contrast validation on token pairs used for text (computed from tokens): light ink/surface 16.3, muted/surface 5.05, faint/surface-2 4.65, primary white/accent 6.41, accent-ink/accent-soft 8.73, success/warning/danger/info on soft backgrounds 5.03–6.08; dark ink/surface 15.3, muted/surface 6.57, faint/surface-2 4.54, primary dark-text/accent 7.45, accent-ink/soft 10.58, status on soft backgrounds 6.35–7.16. Form placeholders use the `--faint` token at full opacity.
- Spacing scale 4/8 px via padding/gap values; table rows 12 px vertical; primary buttons 36 px tall (30 px compact). Numeric/metric fixtures are labelled as fixture preview; Activity counts are explicitly source/fixture-scoped, never presented as live production data.

### States defined

| State | Prototype treatment |
| --- | --- |
| Loading | Inline button progress (`Changing password…`); autosave Saving badge; chat “Running against Draft…” disclosure. |
| Empty | Agents first-run 3-step onboarding; empty Applications, Approvals, Activity, API keys, Webhooks endpoints/deliveries, Knowledge, Workflows, Evaluations, Usage, Operations. |
| Filtered empty | Agents search/project mismatch and Activity filters have Clear filters action. |
| Blocked / partial failure | Appointment Recovery blocked banner, disabled Deploy with Blocked callout; failed run with blocker + recovery; expired credentials in Applications list/detail; replay failure diagnostics. |
| Unavailable / denied | Member role: read-only notices and disabled write controls with reasons in Approvals, Team, Providers, Governance, System, Directory; API-key-only session replaces password form with explanation and no forgot-password link. |
| Saving / saved | Configure shows Saving… → Saved to draft; Deploy only updates Live badge after confirm. |
| Conflict / stale / offline / reconnect | Not faked in fixtures. Reserved for Phase 3/4: revision-conflict recovery banners, stale review dialog, offline banner with retry, stream reconnect state with deduplication. Budgets/tests listed in the baseline doc. |
| Success | Toast + persistent updated state/inline success callout. |

### Responsive and accessibility

- Breakpoints: ≤1080 px split layouts stack to one column; ≤880 px sidebar becomes drawer with backdrop, topbar search compacts, page actions stack, settings nav becomes wrapping pills, tables hide secondary columns (`hide-mobile`) that remain available on detail pages, and dense grids collapse to one column. Playground split panes stack vertically; dedicated mobile switchable pane toggle remains a Phase 4 refinement when the live stream is wired.
- Verified at 390 px phone width (Agents, Applications, Playground, nav drawer) and 1440 px desktop, both themes.
- Keyboard/focus: semantic header/nav/main landmarks; `aria-current` on nav/tabs; native `<dialog>` focus trap and Escape close; command palette (`Cmd/Ctrl+K`) supports ArrowUp/Down/Enter/Escape; visible `:focus-visible` outline; password eye buttons expose `aria-label`, `aria-pressed` and title; form errors use `role="alert"`; toasts use `role="status" aria-live="polite"`; copy/secret panels use `role="status"`.
- `prefers-reduced-motion` disables animations/transitions; smooth transitions kept under 160 ms.
- Screen reader labels on icon-only buttons (`aria-label`), tablists, filter groups, form fields via wrapping labels, and redacted tool-call JSON (`aria-label`).
- Zoom/320 px reflow and formal screen-reader pass are scheduled in Phase 6 qualification; current prototype avoids fixed pixel widths that would block reflow (tables scroll/trim secondary columns).

## Implementation decisions and substitutions (Phase 1 → Phase 2)

The prototype intentionally lives in a standalone `apps/console` package with its own `package.json`, `pnpm-lock.yaml` and `node_modules` so the #124/#125 compatibility work can land without lockfile conflicts. The following Phase 2 suggestions are **not yet adopted**; they are recorded here so the foundation PR makes deliberate choices:

| Suggested in issue | Prototype choice | Decision / follow-up |
| --- | --- | --- |
| TanStack Router / Query | Lightweight hash router + React context fixture store | Acceptable for clickable prototype. Phase 2/3 should adopt a typed router (TanStack Router or equivalent) and server-state query layer with auth/workspace-scoped keys; hash routes will be translated/redirected to `/ui/...` paths. |
| Tailwind semantic tokens | Hand-written CSS custom properties + utility classes | Semantic tokens and contrast are already defined. Phase 2 can keep the token CSS or map tokens into Tailwind; no need to rewrite for visual parity. |
| Radix/shadcn primitives | Native `<dialog>`, custom drawer, semantic buttons/inputs | Native dialog gives focus trap/Escape; Phase 2 accessibility test should decide whether Radix primitives are needed for menus/tooltips/comboboxes. |
| React Hook Form + Zod | Controlled local forms with explicit validators | Sufficient for short dialogs. Phase 3/4 should add schema validation for complex Configure/release forms; share server error mapping (e.g., #124 codes). |
| Feature folders, transport, primitives, routes, tests separate | `src/app` (store/shell), `src/components` (primitives), `src/data` (fixtures), `src/features` (screens), `src/styles` | Keep this boundary; Phase 2 adds `src/transport` and `src/routes` and moves fixtures behind a dev-only provider. |
| Root integration/CI/Docker | Standalone package built with `pnpm --dir apps/console build`; root files untouched | PR2 must coordinate root `package.json`/lockfile/`tsconfig`/ESLint/CI/`Dockerfile` and Fastify serving/fallback + console switch. Prototype is not wired into `/ui` yet. |

Prototype stack at this slice: React 19.3.1, React DOM 19.3.1, Vite 6.4.6, TypeScript 5.9.3, `@vitejs/plugin-react` 4.7.0, `lucide-react` 0.468.0. Scripts: `dev`, `build` (`tsc --noEmit && vite build`), `typecheck`, `preview`.

## Verification evidence (this PR)

- `pnpm --dir apps/console build` — strict TypeScript + Vite production build succeeds.
- Reproducible Playwright fixture verification (14 flows, 0 console/page errors): `apps/console/scripts/verify-prototype.cjs` covers: create agent → deploy first Live version; configure autosave → deploy v5 → rollback Support Triage v6 with Campaign Strategist still v5; failed Activity filter → redacted tool call → Google Workspace reconnect → retry queued; blocked Appointment Recovery deploy leaves Live untouched → token reconnect with eye toggle → deploy v3; connect catalog application; approve request → member read-only; API key create → reveal once → dismiss removes secret → revoke; webhook add derives name → secret once → inspect failed delivery → replay confirmation → Replayed; password validation matrix → eye toggle → success revocation feedback → API-key-only state; team invite validation; provider connect masked key; governance member restrictions; empty fixtures/onboarding; command palette; dark theme/sidebar collapse; copy redacted details; empty states for Applications/Approvals/Activity/API keys/Webhooks.
- Route/dark/mobile capture script: `apps/console/scripts/capture-prototype-screens.cjs` captures all 24 prototype routes, 4 dark-theme screens and phone (390 px) Agents/Applications/Playground/nav drawer. Selected review screenshots are checked in under [`console-prototype/`](console-prototype/):
  - Light: [Agents directory](console-prototype/01-agents-directory.png), [Configure](console-prototype/02-agent-configure.png), [Playground](console-prototype/03-agent-playground.png), [Run inspector](console-prototype/04-activity-run-inspector.png), [Applications](console-prototype/05-applications.png), [Application detail](console-prototype/06-application-detail.png), [Developers quickstart](console-prototype/07-developers-quickstart.png), [Webhooks](console-prototype/08-developers-webhooks.png), [Account & security](console-prototype/09-settings-account.png), [First-run empty state](console-prototype/14-empty-first-run.png).
  - Dark: [Agents](console-prototype/10-dark-agents.png), [Playground](console-prototype/11-dark-playground.png).
  - Phone: [Agents](console-prototype/12-mobile-agents.png), [Navigation drawer](console-prototype/13-mobile-nav.png).
- Baseline measurements, procedures and budgets are in [`console-baseline.md`](console-baseline.md).

## Open questions for product review

1. **Playground mobile panes**: current single-column stack vs switchable Draft/History tabs on phone (Phase 4 when streaming exists).
2. **Approvals binary model**: prototype shows Approve/Reject for both workflow steps and human inputs; typed human-input responses (select/text/schema fields) need the Phase 5 form pattern and must not look like approvals.
3. **Live Playground switch**: target toggle currently explains inspection only; confirm whether live tests should appear as a separate explicit test action when `agents:live-test` is granted.
4. **Agents directory density**: 250-row fixture renders all rows; decide pagination vs virtualized list at Phase 4 based on target list sizes.
5. **Usage/Operations placement**: current split (Usage under Observability; budgets in Usage; dead jobs/incidents/correlation under Activity → Operations; diagnostics under Settings → System) should be confirmed in review before PR5.
6. **Naming**: “Applications” kept for business systems; “Human input” / “Workflow step” badges inside Approvals; “Connect application” dialog can grow into manifest/MCP catalog from Applications.
