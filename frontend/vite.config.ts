/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    port: 3000,
    // Allow the opaque-origin sandbox iframe (Origin: null) to load modules.
    // In production, nginx handles this via its own headers. In dev, the sandbox
    // iframe has no origin (sandbox="allow-scripts" without allow-same-origin)
    // so the browser blocks module loads unless the server sends CORS headers.
    headers: {
      "Access-Control-Allow-Origin": "*",
    },
  },
  build: {
    rollupOptions: {
      // Two HTML entries: the main dashboard app and the sandbox frame document.
      // Vite transforms both: dev serves them with HMR, build bundles + hashes
      // the JS. The sandbox entry is emitted at a stable path (/sandbox.html)
      // so the iframe src can reference it directly.
      input: {
        index: path.resolve(__dirname, "index.html"),
        sandbox: path.resolve(__dirname, "sandbox.html"),
      },
    },
  },
  test: {
    globals: true,
    environment: "jsdom",
    setupFiles: ["./src/test-setup.ts"],
    css: false,
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      reportsDirectory: "./coverage",
      include: ["src/**/*.{ts,tsx}"],
      exclude: [
        "src/**/*.test.{ts,tsx}",
        "src/test-setup.ts",
        "src/main.tsx",
        "src/vite-env.d.ts",
        "src/**/*.d.ts",
        "src/types/**",
        "src/components/panes/types.ts", // type-only module
        // Count page and chart logic even where tests substitute a browser API.
        // The project editor and flow diagram still need more direct coverage.
        "src/components/AutomationProjectEditor.tsx", // Monaco editor and project tree
        "src/lib/monaco-setup.ts", // Monaco worker wiring
        "src/components/FlowDiagram.tsx", // SVG diagram
        // Sandbox runtime/host — requires real iframe + MessagePort (exercised by
        // Playwright e2e, not jsdom unit tests). The pure logic (rpc-types, sdk-broker,
        // sdk-client, module-loader, shim, sandbox-pool) IS unit-tested.
        "src/sandbox/runtime/entry.ts", // iframe bootstrap (postMessage + createRoot)
        "src/sandbox/useSandboxedComponent.ts", // iframe lifecycle hook (real DOM + MessageChannel)
        "src/sandbox/SandboxHost.tsx", // React component mounting real iframes (hook requires real iframe)
      ],
      thresholds: {
        lines: 90,
        statements: 90,
        functions: 90,
        branches: 90,
      },
    },
  },
});
