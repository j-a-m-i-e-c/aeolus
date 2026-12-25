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
      reporter: ["text", "html", "clover", "json-summary"],
      reportsDirectory: "./coverage",
      include: ["**/*.ts"],
      exclude: [
        "connectors/_template/**",
        "coverage/**",
        "**/*.test.ts",
        "__integration__/simulator-harness.ts",
        "__test-helpers__/**",
        "node_modules/**",
        "**/*.d.ts",
      ],
      thresholds: {
        lines: 90,
        branches: 90,
        functions: 90,
        statements: 90,
        "core/**/*.ts": { lines: 90 },
        "mqtt/**/*.ts": { lines: 90 },
        "data-store/**/*.ts": { lines: 90 },
        "automations/**/*.ts": { lines: 90 },
        "simulator/**/*.ts": { lines: 90, branches: 90, functions: 90, statements: 90 },
      },
    },
  },
}));
