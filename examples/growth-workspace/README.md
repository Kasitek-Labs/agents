# KasiTek Growth workspace example

SDK-only reference integration for issue #125. It proves the journey from an
optional project group and a restricted backend key through Draft, Playground
test, Live deploy, pinned conversation, edit/deploy v2 and rollback:

1. Create/reuse the **KasiTek Growth** project group.
2. Issue a backend key restricted to that group with separate
   `agents:read`, `agents:author`, `agents:test`, `agents:deploy`,
   `agents:invoke` and `runs:read` grants.
3. Verify the restricted key cannot request another group.
4. Create **Campaign Strategist** and **Content Writer** through the SDK without
   passing environment IDs.
5. Edit and fixture-test Campaign Strategist's draft before deploy.
6. Deploy v1, open an existing conversation, edit and deploy v2, prove the
   existing conversation stays pinned and a new conversation uses v2.
7. Roll back only Campaign Strategist; **Content Writer** stays draft-only.

```bash
pnpm --dir sdk/typescript build
pnpm --dir examples/growth-workspace install
AGENT_BASE_URL=http://127.0.0.1:3100 AGENT_API_KEY=... node examples/growth-workspace/run.mjs
```

The example uses the deterministic model and prints a sanitized JSON summary
(IDs, versions and deployment resolutions; no API keys). The same scenario and
negative cases run in `test/workspace-agent-lifecycle.test.ts`.
