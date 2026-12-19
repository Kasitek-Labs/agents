import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ConsoleProvider } from "./app/store";
import { ConsoleApp } from "./app/ConsoleApp";
import "@kasitek/agents-ui";

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");

createRoot(root).render(
  <StrictMode>
    <ConsoleProvider>
      <ConsoleApp />
    </ConsoleProvider>
  </StrictMode>,
);
