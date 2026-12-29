import { defineConfig } from "vitest/config";
import { testWorkerCount } from "./test/support/worker-database.js";

export default defineConfig({
  test: {
    environment: "node",
    testTimeout: 30000,
    hookTimeout: 30000,
    exclude: ["**/node_modules/**", "dist/**", "sdk/**", "scripts/release/**/*.test.mjs"],
    globalSetup: ["./test/support/global-setup.ts"],
    setupFiles: ["./test/support/worker-env.ts"],
    fileParallelism: true,
    maxWorkers: testWorkerCount(),
  },
});
