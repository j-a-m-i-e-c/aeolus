import { act, renderHook } from "@testing-library/react";
import { afterAll, expect, it, vi } from "vitest";
import { useProjectWorkerFailed } from "./project-worker";

const config = vi.hoisted(() => vi.fn());
vi.mock("@monaco-editor/react", () => ({ loader: { config } }));
vi.mock("monaco-editor/features/register.all", () => ({}));
vi.mock("monaco-editor/editor", () => ({}));
vi.mock("monaco-editor/languages/definitions/typescript/register", () => ({}));
vi.mock("monaco-editor/languages/definitions/javascript/register", () => ({}));
vi.mock("monaco-editor/languages/features/typescript/register", () => ({ typescriptDefaults: {} }));
vi.mock("monaco-editor/languages/features/json/register", () => ({}));
vi.mock("monaco-editor/editor/editor.worker.js?worker", () => ({ default: class extends EventTarget { role = "plain"; } }));
vi.mock("monaco-editor/languages/features/json/json.worker.js?worker", () => ({ default: class extends EventTarget { role = "formatter"; } }));
vi.mock("./project-ts.worker?worker", () => ({ default: class extends EventTarget { role = "project"; } }));

const previous = self.MonacoEnvironment;
afterAll(() => { self.MonacoEnvironment = previous; });

it("routes project, JSON and fallback language labels to the appropriate worker", async () => {
  await import("./monaco-setup");
  const worker = self.MonacoEnvironment!.getWorker!;
  expect(config).toHaveBeenCalledWith({ monaco: expect.objectContaining({
    typescript: await import("monaco-editor/languages/features/typescript/register"),
  }) });
  const routes = [];
  for (const label of ["typescript", "javascript", "json", "plaintext"]) routes.push(await worker("", label));
  expect(routes.map(item => (item as Worker & { role: string }).role)).toEqual(["project", "project", "formatter", "plain"]);
});

it("a project worker failure affects only that language and clears after a replacement replies", async () => {
  await import("./monaco-setup");
  const worker = self.MonacoEnvironment!.getWorker!;
  const status = renderHook(() => [useProjectWorkerFailed("typescript"), useProjectWorkerFailed("javascript")]);
  const js = await worker("", "javascript");
  const ts = await worker("", "typescript");
  act(() => { js.dispatchEvent(new Event("error")); });
  expect(status.result.current).toEqual([false, true]);
  act(() => { ts.dispatchEvent(new MessageEvent("message")); });
  expect(status.result.current).toEqual([false, true]);
  const replacement = await worker("", "javascript");
  expect(status.result.current).toEqual([false, true]);
  act(() => { replacement.dispatchEvent(new MessageEvent("message")); });
  expect(status.result.current).toEqual([false, false]);
});
