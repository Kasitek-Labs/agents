# KasiTek Agents console (React prototype)

React 19 + Vite 6 + TypeScript prototype for issue
[#126](https://github.com/Kasitek-Labs/agents/issues/126). This package is intentionally
standalone while the #124/#125 backend contracts land: it has its own lockfile and is not
yet part of the root build, Fastify serving, CI or Docker image.

## Run

```bash
pnpm install --ignore-workspace
pnpm dev          # Vite dev server (fixtures only)
pnpm typecheck    # strict TypeScript
pnpm build        # tsc --noEmit + Vite production build into dist/
pnpm preview --host 127.0.0.1 --port 4173
```

The prototype starts signed in with synthetic fixtures. It never calls a backend and never
performs real business writes. Top-bar prototype controls switch fixture mode
(`Populated`, `Empty`, `Large · 250`) and read-only/member role; the theme toggle switches
light/dark.

## Routes

- `#/agents`, `#/agents/:id/overview|playground|configure|activity|versions`
- `#/approvals`
- `#/applications`, `#/applications/:id`
- `#/knowledge`, `#/workflows`
- `#/activity`, `#/activity/:runId`, `#/operations`
- `#/evaluations`, `#/usage`
- `#/developers/quickstart|api-keys|webhooks|documentation`
- `#/settings/account|team|providers|governance|system`

## Source layout

- `src/app/` — shell, hash router, fixture store, theme/toasts/command palette
- `src/components/ui.tsx` — dialogs, drawer, buttons, badges, fields, password field with eye toggle
- `src/data/fixtures.ts` — populated, empty and deterministic 250-agent fixtures
- `src/features/` — agents directory/detail, approvals, applications, developers, activity/operations, settings, resource preview screens
- `src/styles/app.css` — semantic light/dark tokens and responsive layout
- `scripts/` — baseline measurement, fixture verification and route screenshot capture (require Playwright from the repository root devDependencies; pass `NODE_PATH=<repo>/node_modules` when running standalone)

## Verification and design records

- [`docs/verification/console-migration-matrix.md`](../../docs/verification/console-migration-matrix.md) — Phase 0 action inventory, retirements, deep-link translation and #124/#125 gaps
- [`docs/verification/console-baseline.md`](../../docs/verification/console-baseline.md) — asset sizes, cold directory/large-list baseline, measurement procedure and regression budgets
- [`docs/verification/console-design-decisions.md`](../../docs/verification/console-design-decisions.md) — Phase 1 decisions, six reference screens, states, accessibility, substitutions and review questions
- [`docs/verification/console-prototype/`](../../docs/verification/console-prototype/) — selected screenshots (light, dark, phone, empty state)
