# KasiTek Agents console (React)

React 19 + Vite 6 + TypeScript operator console for issue
[#126](https://github.com/Kasitek-Labs/agents/issues/126). It is integrated into the
root workspace build and served by Fastify at `/ui`.

## Build and run

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm build              # builds server, migrations and apps/console/dist
pnpm dev:api            # Fastify API + built React console at http://127.0.0.1:3100/ui
pnpm dev:console        # Vite dev server for apps/console with auth/API/stream proxy to dev:api
```

`pnpm build` runs `build:console` after the server TypeScript build; Vite outputs hashed
assets to `apps/console/dist`. The Fastify server serves `/ui`, `/ui/assets/*` (immutable
cache) and serves the SPA shell only for HTML navigations to non-reserved `/ui/*` paths.
`UI_CONSOLE=legacy` switches `/ui` back to the legacy console without touching agent data.

## Server-driven console

In normal builds the console calls the real `/ui` cookie-session auth, `/ui/account/password`
and `/ui/api/v1/*` adapter (CSRF on mutations). It contains no fixture fallback and never
imports the server-only SDK. For prototype review or measurement:

```bash
VITE_CONSOLE_FIXTURES=1 pnpm run build:console
```

serves the synthetic populated/empty/250-agent fixture modes.

## Routes

- `/ui/agents`, `/ui/agents/:id/overview|playground|configure|activity|versions`
- `/ui/approvals`
- `/ui/applications`, `/ui/applications/:id`
- `/ui/knowledge`, `/ui/workflows`
- `/ui/activity`, `/ui/activity/:runId`, `/ui/operations`
- `/ui/evaluations`, `/ui/usage`
- `/ui/developers/quickstart|api-keys|webhooks|documentation`
- `/ui/settings/account|team|providers|governance|system`

Legacy query deep links (`/ui?agent=...`, `?view=evaluations`, `?view=inbox...`, etc.) are
translated client-side; see the translation table in
[`docs/verification/console-migration-matrix.md`](../../docs/verification/console-migration-matrix.md).

## Source layout

- `src/app/` — shell, history router, live/fixture store, `/ui` transport adapter, shared SSE stream abstraction
- `src/components/ui.tsx` — dialogs, drawer, buttons, badges, fields, password field with eye toggle
- `src/data/fixtures.ts` — synthetic populated/empty/250-agent fixtures (fixture builds only)
- `src/features/` — agents directory/detail, approvals, applications, developers, activity/operations, settings, resource screens, auth screens
- `src/styles/app.css` — semantic light/dark tokens and responsive layout
- `scripts/` — baseline measurement and prototype verification/capture scripts (fixture build)

## Verification and design records

- [`docs/verification/console-migration-matrix.md`](../../docs/verification/console-migration-matrix.md) — action inventory, retirements, deep-link translation and #124/#125 gaps
- [`docs/verification/console-baseline.md`](../../docs/verification/console-baseline.md) — baseline measurements, procedures and regression budgets
- [`docs/verification/console-design-decisions.md`](../../docs/verification/console-design-decisions.md) — design decisions and prototype review screenshots
- [`docs/verification/console-cutover.md`](../../docs/verification/console-cutover.md) — Phase 2–6 integration, browser evidence, rollout/rollback and qualification notes
- `test/react-console-serving.test.ts`, `test/react-console-ui.test.ts`, `test/react-console-stream.test.ts`, `test/react-console-parity.test.ts` — serving/cutover switch, live browser journeys, stream abstraction and API parity
