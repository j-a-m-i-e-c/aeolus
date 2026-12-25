// frontend/src/pages/data-store/CollectionList.test.tsx — collection grid, creation form, and errors

import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";

import { useAuthStore } from "../../store/auth-store";
import { useDataStoreStore } from "../../store/data-store-store";
import { CollectionList } from "./CollectionList";

const mockAuthFetch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-fetch", () => ({ authFetch: mockAuthFetch }));

const state = useDataStoreStore.getState;
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const nameInput = () => screen.getByPlaceholderText("e.g. energy-daily");
const change = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });
const methods = () => mockAuthFetch.mock.calls.map(([, init]) => init?.method ?? "GET");
const created = () => Response.json({ success: true }, { status: 201 });

function holdReply() {
  let release!: (reply: Response) => void;
  mockAuthFetch.mockReturnValueOnce(new Promise<Response>(resolve => { release = resolve; }));
  return (reply: Response) => act(async () => release(reply));
}

function openForm(name: string) {
  click("New Collection");
  change(nameInput(), name);
}

function makeCollection(overrides: Record<string, unknown> = {}) {
  return {
    name: "energy-daily",
    description: "Daily energy usage",
    retentionDays: 30,
    recordCount: 1200,
    oldestRecord: null,
    newestRecord: Date.now() - 60_000,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe("CollectionList", () => {
  beforeEach(() => {
    useAuthStore.setState({ session: Symbol(), isAuthenticated: true });
    useDataStoreStore.setState({ ...useDataStoreStore.getInitialState(), selectCollection: vi.fn() }, true);
    mockAuthFetch.mockReset();
  });

  it("shows the empty state when there are no user collections", () => {
    render(<CollectionList />);
    expect(
      screen.getByText(/No collections yet\./i),
    ).toBeInTheDocument();
  });

  it("renders a card per user collection with record count and retention", () => {
    useDataStoreStore.setState({ collections: [makeCollection()] });
    render(<CollectionList />);
    expect(screen.getByText("energy-daily")).toBeInTheDocument();
    expect(screen.getByText("1,200 records")).toBeInTheDocument();
    expect(screen.getByText("Estimated 234.4 KB")).toBeInTheDocument();
    expect(screen.getByText("30d retention")).toBeInTheDocument();
  });

  it("selects a collection when its card is clicked", () => {
    useDataStoreStore.setState({ collections: [makeCollection()] });
    render(<CollectionList />);
    fireEvent.click(screen.getByText("energy-daily"));
    expect(state().selectCollection).toHaveBeenCalledWith("energy-daily");
  });

  it("groups system metrics collections under the Observability section", () => {
    useDataStoreStore.setState({ collections: [
      makeCollection({ name: "energy-daily" }),
      makeCollection({ name: "_metrics:live:cpu", recordCount: 5 }),
      makeCollection({ name: "_metrics:history:cpu", recordCount: 100 }),
    ] });
    render(<CollectionList />);
    expect(screen.getByText("Observability")).toBeInTheDocument();
    expect(screen.getByText("cpu")).toBeInTheDocument();
    // Combined live + history record counts (5 + 100)
    expect(screen.getByText("105 records")).toBeInTheDocument();
  });

  it("opens the creation form and disables Create until a name is entered", () => {
    render(<CollectionList />);
    fireEvent.click(screen.getByRole("button", { name: /New Collection/i }));
    expect(screen.getByText("Create Collection")).toBeInTheDocument();
    const create = screen.getByRole("button", { name: /^Create$/i });
    expect(create).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText("e.g. energy-daily"), {
      target: { value: "new-col" },
    });
    expect(create).not.toBeDisabled();
  });

  it("submits a new collection and refreshes the list on success", async () => {
    mockAuthFetch.mockResolvedValueOnce(created()).mockResolvedValueOnce(Response.json([makeCollection({ name: "new-col" })]));
    render(<CollectionList />);
    fireEvent.click(screen.getByRole("button", { name: /New Collection/i }));
    fireEvent.change(screen.getByPlaceholderText("e.g. energy-daily"), {
      target: { value: "new-col" },
    });
    fireEvent.change(screen.getByPlaceholderText("What this collection stores"), {
      target: { value: "desc" },
    });
    fireEvent.change(screen.getByPlaceholderText("e.g. 30"), {
      target: { value: "7" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Create$/i }));

    await waitFor(() => expect(mockAuthFetch).toHaveBeenCalledTimes(1));
    const [url, options] = mockAuthFetch.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/data-store\/collections$/);
    expect(options.method).toBe("POST");
    expect(JSON.parse(options.body)).toEqual({
      name: "new-col",
      description: "desc",
      retentionDays: 7,
    });
    expect(await screen.findByRole("heading", { name: "new-col" })).toBeInTheDocument();
    expect(methods()).toEqual(["POST", "GET"]);
    expect(screen.queryByText("Create Collection")).toBeNull();
  });

  it("surfaces the server error message when creation fails", async () => {
    mockAuthFetch.mockResolvedValueOnce({
      ok: false,
      status: 400,
      statusText: "Bad Request",
      json: async () => ({ error: "Name already exists" }),
    });
    render(<CollectionList />);
    fireEvent.click(screen.getByRole("button", { name: /New Collection/i }));
    fireEvent.change(screen.getByPlaceholderText("e.g. energy-daily"), {
      target: { value: "dup" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Create$/i }));

    expect(await screen.findByText("Name already exists")).toBeInTheDocument();
    expect(methods()).toEqual(["POST"]);
    expect(nameInput()).toHaveValue("dup");
    expect(button("Create")).toBeEnabled();
  });

  it("keeps subsequent edits when the previous create is acknowledged", async () => {
    const release = holdReply();
    mockAuthFetch.mockResolvedValueOnce(Response.json([makeCollection()]));
    render(<CollectionList />);
    openForm("energy-daily");
    click("Create");
    change(nameInput(), "next-edit");
    change(screen.getByPlaceholderText("What this collection stores"), "unsent");
    change(screen.getByPlaceholderText("e.g. 30"), "19");
    await release(created());
    expect(nameInput()).toHaveValue("next-edit");
    expect(screen.getByLabelText("Description (optional)")).toHaveValue("unsent");
    expect(screen.getByLabelText(/Retention \(days/)).toHaveValue(19);
    expect(button("Create")).toBeEnabled();
    expect(JSON.parse(mockAuthFetch.mock.calls[0][1].body)).toEqual({ name: "energy-daily" });
    expect(methods()).toEqual(["POST", "GET"]);
  });

  it("owns an in-flight create across repeated clicks, token renewal and leaving the list", async () => {
    const release = holdReply();
    mockAuthFetch.mockResolvedValueOnce(Response.json([makeCollection()]));
    const first = render(<CollectionList />);
    openForm("energy-daily");
    const create = button("Create");
    act(() => { create.click(); create.click(); });
    first.unmount();
    useAuthStore.setState({ accessToken: "renewed" });
    render(<CollectionList />);
    expect(button("Create")).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("energy-daily");
    expect(methods()).toEqual(["POST"]);
    await release(created());
    expect(screen.getByRole("heading", { name: "energy-daily" })).toBeInTheDocument();
    expect(screen.queryByText("Create Collection")).toBeNull();
  });

  it("discards closed drafts without letting an older success close a new form", async () => {
    const release = holdReply();
    mockAuthFetch.mockResolvedValueOnce(Response.json([makeCollection()]));
    const first = render(<CollectionList />);
    openForm("energy-daily");
    click("Create");
    click("Close collection form");
    first.unmount();
    render(<CollectionList />);
    click("New Collection");
    expect(nameInput()).toHaveValue("");
    change(nameInput(), "next-edit");
    expect(button("Create")).toBeDisabled();
    await release(created());
    expect(screen.getByLabelText("Name")).toHaveValue("next-edit");
    expect(button("Create")).toBeEnabled();
  });

  it.each([
    ["lost response", new Error("raw network detail")],
    ["request timeout", new Response(null, { status: 408 })],
    ["server error", Response.json({ error: "raw server detail" }, { status: 503 })],
    ["malformed receipt", Response.json({ success: "false" }, { status: 201 })],
  ])("keeps the draft and offers a read-only refresh after %s", async (_reason, reply) => {
    if (reply instanceof Error) mockAuthFetch.mockRejectedValueOnce(reply);
    else mockAuthFetch.mockResolvedValueOnce(reply);
    mockAuthFetch.mockResolvedValueOnce(Response.json([])).mockResolvedValueOnce(Response.json([makeCollection()]));
    const first = render(<CollectionList />);
    openForm("energy-daily");
    click("Create");
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not confirm.*energy-daily/i);
    expect(screen.queryByText(/raw /)).toBeNull();
    expect(methods()).toEqual(["POST", "GET"]);
    first.unmount();
    render(<CollectionList />);
    expect(nameInput()).toHaveValue("energy-daily");
    expect(button("Create")).toBeDisabled();
    click("Refresh collections");
    expect(await screen.findByRole("heading", { name: "energy-daily" })).toBeInTheDocument();
    expect(methods()).toEqual(["POST", "GET", "GET"]);
  });

  it("does not resubmit a confirmed name while the list lags behind a description-only edit", async () => {
    const release = holdReply();
    const refresh = holdReply();
    render(<CollectionList />);
    openForm("energy-daily");
    click("Create");
    change(screen.getByLabelText("Description (optional)"), "next description");
    await release(created());
    expect(screen.getByLabelText("Description (optional)")).toHaveValue("next description");
    expect(button("Create")).toBeDisabled();
    await refresh(Response.json([makeCollection()]));
    click("Dismiss");
    expect(button("Create")).toBeDisabled();
    change(nameInput(), "another");
    expect(button("Create")).toBeEnabled();
    expect(methods()).toEqual(["POST", "GET"]);
  });

  it("never turns a list check into a write and allows a deliberate new submission", async () => {
    mockAuthFetch.mockRejectedValueOnce(new Error("lost"));
    const refresh = holdReply();
    render(<CollectionList />);
    openForm("new");
    click("Create");
    await screen.findByRole("alert");
    expect(button("I’ve checked the list")).toBeDisabled();
    await refresh(Response.json([]));
    click("I’ve checked the list");
    expect(button("Create")).toBeEnabled();
    expect(methods()).toEqual(["POST", "GET"]);
    mockAuthFetch.mockResolvedValueOnce(created()).mockResolvedValueOnce(Response.json([makeCollection({ name: "new" })]));
    click("Create");
    expect(await screen.findByRole("heading", { name: "new" })).toBeInTheDocument();
    expect(methods()).toEqual(["POST", "GET", "POST", "GET"]);
  });

  it("keeps a lost receipt locked through a failed refresh until a valid list arrives", async () => {
    mockAuthFetch.mockRejectedValueOnce(new Error("lost"))
      .mockResolvedValueOnce(Response.json({ error: "unavailable" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json([]));
    const first = render(<CollectionList />);
    openForm("unverified");
    click("Create");
    expect(await screen.findByText(/could not refresh collections/i)).toBeInTheDocument();
    first.unmount();
    render(<CollectionList />);
    expect(screen.queryByText(/No collections yet/)).toBeNull();
    expect(button("I’ve checked the list")).toBeDisabled();
    expect(button("Create")).toBeDisabled();
    click("Refresh collections");
    await waitFor(() => expect(button("I’ve checked the list")).toBeEnabled());
    expect(screen.queryByText(/could not refresh collections/i)).toBeNull();
    expect(button("Create")).toBeDisabled();
    click("I’ve checked the list");
    expect(nameInput()).toHaveValue("unverified");
    expect(button("Create")).toBeEnabled();
    expect(methods()).toEqual(["POST", "GET", "GET"]);
  });

  it("retires outstanding work when the signed-in session changes", async () => {
    const release = holdReply();
    render(<CollectionList />);
    openForm("previous");
    click("Create");
    act(() => useAuthStore.setState({ session: Symbol() }));
    expect(screen.queryByText("Create Collection")).toBeNull();
    openForm("next");
    await release(created());
    expect(nameInput()).toHaveValue("next");
    expect(button("Create")).toBeEnabled();
    expect(methods()).toEqual(["POST"]);
  });
});
