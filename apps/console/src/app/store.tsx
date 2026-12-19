/// <reference types="vite/client" />
import type { ReactNode } from "react";
import { AgentsUiRuntimeProvider } from "@kasitek/agents-ui/store";
import {
  agents,
  apiKeys,
  applications,
  approvals,
  deliveries,
  largeAgents,
  members,
  projects,
  runs,
  webhookEndpoints,
} from "../data/fixtures";

const FIXTURE_BUILD = import.meta.env.VITE_CONSOLE_FIXTURES === "1";

const fixtures = {
  agents,
  largeAgents,
  applications,
  approvals,
  runs,
  apiKeys,
  webhooks: webhookEndpoints,
  deliveries,
  projects,
  members,
};

export function ConsoleProvider({ children }: { children: ReactNode }) {
  return (
    <AgentsUiRuntimeProvider
      mode={FIXTURE_BUILD ? "fixture" : "live"}
      fixtures={fixtures}
      authMode="console"
      routeMode="history"
      basePath="/ui"
      themeKey="kasitek-console-theme"
    >
      {children}
    </AgentsUiRuntimeProvider>
  );
}
