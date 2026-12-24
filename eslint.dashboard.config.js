// Keep the targeted dashboard command aligned with the repository lint gate.
import standard from "./eslint.config.js";

export default [
  ...standard,
  { ignores: ["frontend/src/**/*.test.{ts,tsx}", "frontend/src/**/*.d.ts"] },
];
