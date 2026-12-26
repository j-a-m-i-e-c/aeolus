/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";

export default defineConfig({
  plugins: [react(), {
    name: "verify-monaco-sanitizer",
    apply: "build",
    generateBundle(_options, bundle) {
      const modules = Object.values(bundle).flatMap(output => output.type === "chunk" ? output.moduleIds : []);
      if (!modules.some(id => id.endsWith("/dompurify/dist/purify.es.mjs"))
          || modules.some(id => id.includes("/monaco-editor/") && id.includes("/dompurify/"))) {
        this.error("Expected the installed DOMPurify package and no bundled Monaco copy.");
      }
    },
  }],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      // Monaco 0.58 also ships a separate copy of DOMPurify inside its ESM tree.
      // Route the editor's relative import to the same version as the npm override.
      "./dompurify/dompurify.js": path.resolve(__dirname, "node_modules/dompurify/dist/purify.es.mjs"),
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
    // Retain Vite 6's browser targets when switching to the Vite 8 bundler.
    target: ["es2020", "edge88", "firefox78", "chrome87", "safari14"],
    rolldownOptions: {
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
      reporter: ["text", "html", "json-summary"],
      reportsDirectory: "./coverage",
      include: ["src/**/*.{ts,tsx}"],
      exclude: [
        "src/**/*.test.{ts,tsx}",
        "src/test-setup.ts",
        "src/**/*.d.ts",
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
