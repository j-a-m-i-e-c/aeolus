// frontend/src/components/Layout.test.tsx — Sidebar shell wraps its children

import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";

// Health polling with the real sidebar is covered by Layout.health.test.tsx.
vi.mock("../lib/api-client", () => ({ fetchHealth: async () => { throw new Error("offline"); } }));
vi.mock("./Sidebar", () => ({
  Sidebar: ({ mobileOpen, onClose }: { mobileOpen?: boolean; onClose?: () => void }) => (
    <nav data-testid="sidebar" data-mobile-open={String(Boolean(mobileOpen))}>
      sidebar
      <button type="button" onClick={() => onClose?.()}>sidebar-close</button>
    </nav>
  ),
}));

import { useDeviceStore } from "../store/device-store";
import { clearDashboardLayout, useDashboardStore } from "../store/dashboard-store";
import { Layout } from "./Layout";

describe("Layout", () => {
  it.each([
    { layoutRevision: 4, layoutConflict: false, retry: true },
    { layoutRevision: null, layoutConflict: false, retry: false },
    { layoutRevision: 4, layoutConflict: true, retry: false },
  ])("offers a retry only against an unconflicted base ($layoutRevision, $layoutConflict)", ({ layoutRevision, layoutConflict, retry }) => {
    const persistLayout = vi.fn();
    const resetLayout = vi.fn();
    useDashboardStore.setState({ layoutRevision, layoutConflict, layoutSaveFailed: !layoutConflict, persistLayout, resetLayout });
    const view = render(<Layout><span>content</span></Layout>);
    try {
      expect(screen.getByRole("alert")).toHaveTextContent("Reloading discards unsaved layout changes");
      fireEvent.click(screen.getByRole("button", { name: retry ? "Retry save" : "Reload latest layout" }));
      expect(persistLayout).toHaveBeenCalledTimes(retry ? 1 : 0);
      expect(resetLayout).toHaveBeenCalledTimes(retry ? 0 : 1);
    } finally {
      view.unmount();
      clearDashboardLayout();
    }
  });

  it("renders the sidebar alongside the provided children", () => {
    render(
      <Layout>
        <p>page content</p>
      </Layout>,
    );
    expect(screen.getByTestId("sidebar")).toBeInTheDocument();
    expect(screen.getByText("page content")).toBeInTheDocument();
  });

  it("places children inside the main content region", () => {
    render(
      <Layout>
        <span>inner</span>
      </Layout>,
    );
    const main = document.querySelector("main");
    expect(main).not.toBeNull();
    expect(main).toHaveTextContent("inner");
  });

  it("keeps the data write warning visible until dismissed without blocking the page", () => {
    useDeviceStore.getState().setDataWriteWarning(true);
    const action = vi.fn();
    render(<Layout><button onClick={action}>Open logs</button></Layout>);
    expect(screen.getByRole("alert")).toHaveTextContent("Some automation data was not saved");
    fireEvent.click(screen.getByRole("button", { name: "Open logs" }));
    expect(action).toHaveBeenCalledOnce();
    expect(screen.getByRole("alert")).toHaveTextContent("Actions may already have run");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss data write warning" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(useDeviceStore.getState().dataWriteWarning).toBe(false);
  });

  // The narrow-viewport shell: the sidebar is hidden behind a hamburger, and
  // Layout owns whether it is open. There is no scrim to dismiss until it is.
  describe("mobile navigation", () => {
    const trigger = () => screen.getByRole("button", { name: "Open navigation" });
    const scrim = () => screen.queryByRole("button", { name: "Close navigation" });

    it("starts closed, with no dismiss scrim", () => {
      render(<Layout><span>inner</span></Layout>);
      expect(trigger()).toHaveAttribute("aria-expanded", "false");
      expect(screen.getByTestId("sidebar")).toHaveAttribute("data-mobile-open", "false");
      expect(scrim()).not.toBeInTheDocument();
    });

    it("opens the sidebar and shows a dismiss scrim when the trigger is pressed", () => {
      render(<Layout><span>inner</span></Layout>);
      fireEvent.click(trigger());
      expect(trigger()).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByTestId("sidebar")).toHaveAttribute("data-mobile-open", "true");
      expect(scrim()).toBeInTheDocument();
    });

    it("closes again when the scrim is pressed", () => {
      render(<Layout><span>inner</span></Layout>);
      fireEvent.click(trigger());
      fireEvent.click(scrim()!);
      expect(screen.getByTestId("sidebar")).toHaveAttribute("data-mobile-open", "false");
      expect(scrim()).not.toBeInTheDocument();
    });

    it("closes when the sidebar itself requests it, e.g. after navigating", () => {
      render(<Layout><span>inner</span></Layout>);
      fireEvent.click(trigger());
      fireEvent.click(screen.getByRole("button", { name: "sidebar-close" }));
      expect(screen.getByTestId("sidebar")).toHaveAttribute("data-mobile-open", "false");
      expect(scrim()).not.toBeInTheDocument();
    });
  });
});
