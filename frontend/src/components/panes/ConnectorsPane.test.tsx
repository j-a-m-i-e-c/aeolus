import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { ConnectorsPane } from "./ConnectorsPane";

const access = vi.hoisted(() => ({ canRead: true }));
vi.mock("../../hooks/useTabPermission", () => ({
  useTabPermission: (id: string) => ({ canRead: id === "default-connectors" && access.canRead }),
}));
vi.mock("../ConnectorsPage", () => ({
  ConnectorsPage: () => <div data-testid="connectors-page">connectors page</div>,
}));

describe("ConnectorsPane", () => {
  it.each([true, false])("keeps connector management on the pinned route with read access %s", canRead => {
    access.canRead = canRead;
    render(<MemoryRouter><ConnectorsPane config={{}} /></MemoryRouter>);
    expect(screen.queryByTestId("connectors-page")).toBeNull();
    if (canRead) expect(screen.getByRole("link", { name: "Open Connectors" })).toHaveAttribute("href", "/connectors");
    else {
      expect(screen.queryByRole("link")).toBeNull();
      expect(screen.getByText(/Ask an admin/)).toBeInTheDocument();
    }
  });
});
