import * as React from "react";
import * as ReactDOM from "react-dom";
import { createRoot } from "react-dom/client";
import * as jsxRuntime from "react/jsx-runtime";
import { BrowserRouter, type NavigateOptions, type To } from "react-router-dom";
import { LazyMotion, domAnimation } from "framer-motion";
import App from "./App";
import { bindDashboardSession } from "./lib/dashboard-session";
// Self-hosted fonts (no Google Fonts CDN) — keeps the app fully local/offline.
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/inter/700.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
// Wordmark only, so just the one weight it uses. Self-hosted like the others:
// the host CSP allows font-src 'self', and @fontsource emits woff2 into /assets.
import "@fontsource/manrope/700.css";
import "./index.css";

// Register external dependencies as globals so dynamically loaded UI modules
// can resolve React imports without bundling their own copy.
declare global {
  interface Window {
    __AEOLUS_EXTERNALS__: Record<string, unknown>;
  }
}

window.__AEOLUS_EXTERNALS__ = {
  "react": React,
  "react-dom": ReactDOM,
  "react/jsx-runtime": jsxRuntime,
};

// BrowserRouter's declarative navigation is synchronous. React Router also
// types the async data router here. Remove this overload if switching routers.
declare module "react-router" {
  interface NavigateFunction {
    (to: To, options?: NavigateOptions): void;
    (delta: number): void;
  }
}

const unbindSession = bindDashboardSession();
if (import.meta.hot) import.meta.hot.dispose(unbindSession);

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <BrowserRouter>
      {/* The grid owns dragging and layout. Motion only needs animation and gestures. */}
      <LazyMotion features={domAnimation} strict>
        <App />
      </LazyMotion>
    </BrowserRouter>
  </React.StrictMode>,
);
