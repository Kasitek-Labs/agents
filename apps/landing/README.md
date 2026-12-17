# KasiTek Agents landing

Public React/Vite landing page for KasiTek Agents. The Fastify API serves the built
`apps/landing/dist` output at `/`, while the operator console remains at `/ui/`.

## Build and run

```bash
pnpm build              # builds server, console, landing and migrations
pnpm dev:api            # Fastify API + built console at /ui and landing at /
pnpm dev:landing        # Vite dev server for apps/landing on http://127.0.0.1:3102
```

`dev:landing` proxies `/ui` to the local API (`CONSOLE_DEV_API`, default
`http://127.0.0.1:3100`). The landing page links directly to `/ui/`; there is no
separate marketing hostname or redirect.
