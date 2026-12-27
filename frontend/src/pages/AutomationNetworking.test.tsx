import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AutomationNetworking } from "./AutomationNetworking";

const request = vi.hoisted(() => vi.fn());
vi.mock("../lib/auth-fetch", () => ({ authFetch: request }));

const site = {
  enabled: false, revision: 7, networks: [] as string[], suggestions: ["192.168.1.0/24"],
  projects: [
    { id: "p1", name: "Water Management", allowed: false },
    { id: "p2", name: "Site Energy", allowed: false },
  ],
};
const granted = {
  ...site, enabled: true, revision: 8, networks: ["192.168.1.0/24"],
  projects: [{ ...site.projects[0], allowed: true }, site.projects[1]],
};
const save = () => screen.getByRole("button", { name: "Save changes" });
const local = () => screen.findByRole("switch", { name: "Allow local HTTP requests" });
const ranges = () => screen.getByRole("textbox", { name: "Approved networks" });
const change = (value: string) => fireEvent.change(ranges(), { target: { value } });
const project = (name: string) => screen.getByRole("checkbox", { name });
const reload = () => fireEvent.click(screen.getByRole("button", { name: "Reload saved settings" }));
const writes = () => request.mock.calls.filter(([, opts]) => opts.method === "PUT").map(([, opts]) => JSON.parse(opts.body));

describe("Automation networking", () => {
  beforeEach(() => { request.mockReset(); });

  it("requires an explicit network choice and grants only the selected projects when saved", async () => {
    request.mockResolvedValueOnce(Response.json(site)).mockResolvedValueOnce(Response.json(granted));
    render(<AutomationNetworking />);
    expect(await local()).not.toBeChecked();
    expect(ranges()).toHaveValue("");
    expect(save()).toBeDisabled();
    fireEvent.click(await local());
    expect(save()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Add 192.168.1.0/24" }));
    expect(ranges()).toHaveValue("192.168.1.0/24");
    expect(screen.queryByRole("button", { name: "Add 192.168.1.0/24" })).toBeNull();
    fireEvent.click(project("Water Management"));
    expect(project("Site Energy")).not.toBeChecked();
    expect(writes()).toEqual([]);
    fireEvent.click(save());
    expect(await screen.findByText("Changes saved")).toBeInTheDocument();
    expect(writes()).toEqual([{ enabled: true, networks: ["192.168.1.0/24"], projectIds: ["p1"], revision: 7 }]);
    expect(save()).toBeDisabled();
    fireEvent.click(project("Water Management"));
    expect(screen.getByRole("status")).toHaveTextContent("Unsaved changes");
    expect(save()).toBeEnabled();
  });

  it("pauses site access without losing grants, and allows edits while paused", async () => {
    request.mockResolvedValueOnce(Response.json(granted))
      .mockResolvedValueOnce(Response.json({ ...granted, enabled: false, revision: 9 }))
      .mockResolvedValueOnce(Response.json({ ...site, networks: ["10.2.0.0/16", "192.168.1.0/24"], revision: 10 }));
    render(<AutomationNetworking />);
    fireEvent.click(await local());
    fireEvent.click(save());
    await screen.findByText("Changes saved");
    expect(project("Water Management")).toBeChecked();
    change(" 10.2.0.0/16  \n\n192.168.1.0/24\n");
    fireEvent.click(project("Water Management"));
    fireEvent.click(save());
    await screen.findByText("Changes saved");
    expect(writes()).toEqual([
      { enabled: false, networks: ["192.168.1.0/24"], projectIds: ["p1"], revision: 8 },
      { enabled: false, networks: ["10.2.0.0/16", "192.168.1.0/24"], projectIds: [], revision: 9 },
    ]);
  });

  it("preserves refused input so a network can be corrected", async () => {
    request.mockResolvedValueOnce(Response.json(site))
      .mockResolvedValueOnce(Response.json({ error: "Use a private IPv4 network." }, { status: 400 }));
    render(<AutomationNetworking />);
    await local();
    change("127.0.0.0/8");
    fireEvent.click(save());
    expect(await screen.findByRole("alert")).toHaveTextContent("Use a private IPv4 network.");
    expect(ranges()).toHaveValue("127.0.0.0/8");
    change("10.0.0.0/8");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(save()).toBeEnabled();
  });

  it("requires a reload after a stale change and never reapplies a revoked grant", async () => {
    request.mockResolvedValueOnce(Response.json(granted))
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ ...site, revision: 9 }));
    render(<AutomationNetworking />);
    await local();
    change("10.2.0.0/16");
    fireEvent.click(save());
    expect(await screen.findByRole("alert")).toHaveTextContent("changed elsewhere");
    expect(save()).toBeDisabled();
    expect(ranges()).toHaveValue("10.2.0.0/16");
    reload();
    await screen.findByDisplayValue("");
    expect(project("Water Management")).not.toBeChecked();
    expect(save()).toBeDisabled();
    expect(writes()).toHaveLength(1);
  });

  it("reports a failed initial load and retries without granting anything", async () => {
    request.mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(Response.json({ ...site, suggestions: [], projects: [] }));
    render(<AutomationNetworking />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load");
    reload();
    expect(await screen.findByText("No eligible projects yet.")).toBeInTheDocument();
    expect(screen.queryByText("Detected networks")).toBeNull();
    expect(writes()).toEqual([]);
  });

  it("distinguishes projects with matching names", async () => {
    request.mockResolvedValueOnce(Response.json({ ...site, projects: [site.projects[0], { ...site.projects[0], id: "p3" }] }));
    render(<AutomationNetworking />);
    await local();
    fireEvent.click(project("Water Management p3"));
    expect(project("Water Management p1")).not.toBeChecked();
    expect(project("Water Management p3")).toBeChecked();
  });

  it.each(["lost", "incomplete", "stale"])("requires a fresh read after a %s receipt", async outcome => {
    request.mockResolvedValueOnce(Response.json(granted));
    if (outcome === "lost") request.mockRejectedValueOnce(new Error("offline"));
    else request.mockResolvedValueOnce(Response.json(outcome === "incomplete" ? { revision: 9 } : granted));
    render(<AutomationNetworking />);
    fireEvent.click(await local());
    fireEvent.click(save());
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not confirm");
    expect(save()).toBeDisabled();
    expect(screen.queryByText("Changes saved")).toBeNull();
  });

  it("locks the form while saving and ignores a late receipt after timeout", async () => {
    let finish!: (response: Response) => void;
    request.mockResolvedValueOnce(Response.json(granted))
      .mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    render(<AutomationNetworking />);
    fireEvent.click(await local());
    vi.useFakeTimers();
    try {
      fireEvent.click(save());
      expect(save()).toBeDisabled();
      expect(project("Water Management")).toBeDisabled();
      await act(async () => { vi.advanceTimersByTime(30_000); });
      expect(screen.getByRole("alert")).toHaveTextContent("Could not confirm");
      await act(async () => finish(Response.json({ ...granted, enabled: false, revision: 9 })));
      expect(save()).toBeDisabled();
      expect(screen.getByRole("alert")).toHaveTextContent("Could not confirm");
    } finally {
      vi.useRealTimers();
    }
  });
});
