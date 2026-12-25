import { act, renderHook } from "@testing-library/react";
import { afterAll, expect, it, vi } from "vitest";
import { useProjectWorkerFailed } from "./project-worker";

vi.mock("@monaco-editor/react", () => ({ loader: { config() {} } }));
vi.mock("monaco-editor/esm/vs/editor/edcore.main.js", () => ({}));
vi.mock("monaco-editor/esm/vs/editor/editor.api.js", () => ({}));
vi.mock("monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution.js", () => ({}));
vi.mock("monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution.js", () => ({}));
vi.mock("monaco-editor/esm/vs/language/typescript/monaco.contribution.js", () => ({}));
vi.mock("monaco-editor/esm/vs/language/json/monaco.contribution.js", () => ({}));
vi.mock("monaco-editor/esm/vs/editor/editor.worker?worker", () => ({ default: class extends EventTarget { role = "plain"; } }));
vi.mock("monaco-editor/esm/vs/language/json/json.worker?worker", () => ({ default: class extends EventTarget { role = "formatter"; } }));
vi.mock("./project-ts.worker?worker", () => ({ default: class extends EventTarget { role = "project"; } }));

const previous = self.MonacoEnvironment;
afterAll(() => { self.MonacoEnvironment = previous; });

it("routes project, JSON and fallback language labels to the appropriate worker", async () => {
  await import("./monaco-setup");
  const worker = self.MonacoEnvironment!.getWorker!;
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
