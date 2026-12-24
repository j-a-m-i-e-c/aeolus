// Opt-in while existing dashboard findings are being resolved. Keep the
// standard zero-warning config and the production rule set in one place.
import standard, { promiseRules } from "./eslint.config.js";

export default [
  ...standard,
  { ignores: ["frontend/src/**/*.test.{ts,tsx}", "frontend/src/**/*.d.ts"] },
  {
    files: ["frontend/src/**/*.{ts,tsx}"],
    languageOptions: {
      parserOptions: { project: "./frontend/tsconfig.json", tsconfigRootDir: import.meta.dirname },
    },
    rules: Object.fromEntries(Object.keys(promiseRules).map(name => [name, "warn"])),
  },
];
