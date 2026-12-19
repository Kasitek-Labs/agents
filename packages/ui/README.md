# @kasitek/agents-ui

Shared React components, feature screens, transport helpers, and design tokens for KasiTek Agents and KasiTek Nexus.

## License

Apache-2.0. See [LICENSE](LICENSE).

## Usage

```tsx
import { Badge, Button, Field, Modal, cx } from "@kasitek/agents-ui";
import { AgentsUiProvider, useAgentsUi } from "@kasitek/agents-ui/context";
import { configureAgentsUiApi } from "@kasitek/agents-ui/api";
```

Importing the package root loads the shared theme and primitive styles. The stylesheet is also available at `@kasitek/agents-ui/styles.css`.

### Exports

- `@kasitek/agents-ui` — primitives and shared API/context/stream helpers
- `@kasitek/agents-ui/context` — `AgentsUiProvider`, `useAgentsUi`, and store contracts
- `@kasitek/agents-ui/api` — `ApiError`, `apiV1`, `apiV1Binary`, `apiUrl`, `configureAgentsUiApi`, and request helpers
- `@kasitek/agents-ui/stream` — SSE parser and reconnect/dedupe stream client
- `@kasitek/agents-ui/types` — shared domain view types
- `@kasitek/agents-ui/features/*` — shared Agent Server screens:
  - `AgentsDirectory`, `AgentDetail`
  - `ActivityScreen`, `OperationsScreen`, `RunInspector`
  - `ApprovalsScreen`
  - `ApplicationsScreen`, `ApplicationDetail`
  - `DevelopersScreen`
  - `MemoryScreen`, `MemoryExplorer`
  - `ResourceScreens` (`KnowledgeScreen`, `WorkflowsScreen`, `EvaluationsScreen`, `UsageScreen`)
  - `SettingsScreen`

## Integration model

Feature screens read data and actions through `useAgentsUi()` rather than importing a store directly. The host application supplies an `AgentsUiStore` provider:

- The open-source Agents console supplies its live Agent Server store and `/ui` transport.
- KasiTek Nexus can provide the same store contract backed by its Cloud API host proxy.

The API layer is configurable via `configureAgentsUiApi({ uiBase, apiBase, fetchImpl, credentials })`. Defaults match the console's same-origin `/ui` adapter.

Fixtures, auth screens, and the console shell remain in `apps/console`; the shared package contains no fixture data.
