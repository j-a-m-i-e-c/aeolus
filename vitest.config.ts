import { defineConfig } from "vitest/config";

export default defineConfig(({ mode }) => ({
  test: {
    globals: true,
    // Select individual Docker suites, so broker-free tests in the same file still run.
    env: {
      AEOLUS_TEST_DOCKER: mode === "no-broker" ? "skip"
        : mode === "integration" && process.env.GITHUB_ACTIONS === "true" ? "required" : "auto",
    },
    root: "src/",
    include: [
      "**/*.test.ts",
      "**/*.property.test.ts",
      "__integration__/**/*.integration.test.ts",
    ],
    testTimeout: 5000,
    setupFiles: ["__test-helpers__/secrets-test-setup.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "clover"],
      reportsDirectory: "./coverage",
      include: ["**/*.ts"],
      exclude: [
        // Process bootstrap runs in a separate Node process in smoke and
        // browser tests. This report covers code exercised inside Vitest.
        "index.ts",
        "connectors/_template/**",
        "coverage/**",
        "**/*.test.ts",
        "**/*.property.test.ts",
        "__integration__/**",
        "__test-helpers__/**",
        "node_modules/**",
        "**/*.d.ts",
        // Simulator scenarios are demo/integration FIXTURES: illustrative device
        // models with heavy command-validation and fault-injection branching.
        // Their behaviour is covered by the scenario tests, but they are not
        // product runtime, so exclude them from the coverage metric (paths here
        // are relative to the `src/` coverage root).
        "simulator/scenarios/**",
      ],
      thresholds: {
        lines: 90,
        branches: 90,
        functions: 90,
        "core/**/*.ts": { lines: 85 },
        "mqtt/**/*.ts": { lines: 80 },
        "data-store/**/*.ts": { lines: 80 },
        "automations/**/*.ts": { lines: 50 },
      },
    },
  },
}));
