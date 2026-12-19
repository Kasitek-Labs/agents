import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const root = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const devApi = process.env.CONSOLE_DEV_API ?? "http://127.0.0.1:3100";

export default defineConfig({
  root,
  plugins: [react()],
  resolve: {
    alias: [
      {
        find: /^@kasitek\/agents-ui$/,
        replacement: fileURLToPath(new URL("../../packages/ui/src/index.ts", import.meta.url)),
      },
      {
        find: /^@kasitek\/agents-ui\/(.*)$/,
        replacement: `${fileURLToPath(new URL("../../packages/ui/src", import.meta.url))}/$1`,
      },
    ],
  },
  base: "/ui/",
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: true,
  },
  server: {
    fs: {
      // The shared UI package lives outside this app directory in the monorepo.
      allow: [root, repoRoot],
    },
    proxy: {
      // Local development proxies auth, account, API, OAuth and stream endpoints
      // to the real Fastify server while Vite serves the React entrypoint.
      "^/ui/(api|session|login|register|auth|account|activity|run-events|run-timelines|evaluations/runs|oauth)": {
        target: devApi,
        changeOrigin: false,
      },
    },
  },
});
