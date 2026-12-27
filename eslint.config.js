import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";

const promiseRules = {
  "@typescript-eslint/no-floating-promises": "error",
  "@typescript-eslint/no-misused-promises": "error",
  "@typescript-eslint/await-thenable": "error",
};

export default tseslint.config(
  {
    ignores: [
      "dist/",
      "node_modules/",
      "frontend/dist/",
      "**/coverage/",
      // The SDK verifier removes these temporary bundles when its checks finish.
      ".private-test-??????/",
      // Playwright run artifacts
      "playwright-report/",
      "test-results/",
      // Authored demo Automation Project source — content, not application code.
      // It targets the Aeolus sandbox rather than this project: `var` suits the
      // ES5 isolate, the sandbox supplies globals (devices/state/events/log)
      // that are not TS symbols here, and the UI modules take deliberately
      // untyped projection state. It is also outside tsconfig's `include`, so it
      // has never been type-checked or linted — it previously lived inside
      // template strings in demo/seed/tabs/*.mjs, and the multi-file project
      // restructure merely turned it into real files on disk.
      //
      // It is not unverified: src/simulator/deployment.test.ts and the seed path
      // compile every project through the real esbuild-based project compiler
      // (src/automations/automation-project.ts), which is what actually has to
      // accept this source.
      "demo/seed/projects/",
    ],
  },
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", destructuredArrayIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-explicit-any": "warn",
      "consistent-return": "warn",
    },
  },
  // Relax rules for test files (includes React component tests, *.test.tsx)
  {
    files: ["**/*.test.ts", "**/*.test.tsx", "**/*.property.test.ts", "**/*.integration.test.ts", "e2e/**/*.ts"],
    rules: {
      "@typescript-eslint/no-unused-expressions": "off",
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", destructuredArrayIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" }],
      "consistent-return": "off",
    },
  },
  // Use the backend production project. The test project and Playwright
  // have different compiler settings and their own type checks.
  {
    files: ["src/**/*.ts"],
    ignores: ["src/**/*.test.ts"],
    languageOptions: {
      parserOptions: { project: "./tsconfig.json", tsconfigRootDir: import.meta.dirname },
    },
    rules: promiseRules,
  },
  {
    files: ["src/**/*.test.ts"],
    languageOptions: {
      parserOptions: { project: "./tsconfig.tests.json", tsconfigRootDir: import.meta.dirname },
    },
    // Legacy backend test doubles still use explicit any. Dashboard and
    // Playwright tests follow the application rule.
    rules: { ...promiseRules, "@typescript-eslint/no-explicit-any": "off" },
  },
  // Playwright assertions and actions return promises. Catch missing awaits
  // even when the browser suite itself runs only on the daily schedule.
  {
    files: ["e2e/**/*.ts", "playwright.config.ts"],
    languageOptions: {
      parserOptions: { project: "./e2e/tsconfig.json", tsconfigRootDir: import.meta.dirname },
    },
    rules: promiseRules,
  },
  // Use the dashboard project for its own React, router and editor types.
  {
    files: ["frontend/src/**/*.{ts,tsx}"],
    ignores: ["frontend/src/**/*.d.ts"],
    languageOptions: {
      parserOptions: { project: "./frontend/tsconfig.json", tsconfigRootDir: import.meta.dirname },
    },
    rules: promiseRules,
  },
  // Frontend (React + TSX) — adds JSX/hooks coverage the backend config lacked
  {
    files: ["frontend/src/**/*.{ts,tsx}"],
    plugins: {
      "react-hooks": reactHooks,
      "react-refresh": reactRefresh,
    },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
      "react-refresh/only-export-components": ["warn", { allowConstantExport: true }],
      // React effects legitimately mix `return;` guards with `return () => cleanup`,
      // which this rule flags as inconsistent. TS return types cover the real cases.
      "consistent-return": "off",
    },
  },
  // The custom-UI type shim mirrors React's own upstream typings (IntrinsicElements
  // catch-all, FC/hook generics), which are intentionally `any`. Scope the exemption
  // to that file so `any` is still caught in every other declaration file.
  {
    files: ["**/ui-types.d.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
);
