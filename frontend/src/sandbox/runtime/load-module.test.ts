import { render } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadModule, SANDBOX_EXTERNALS_GLOBAL } from "./module-loader";

// jsdom has no object URLs. Import the actual rewritten source via a data
// URL instead. Chromium exercises the browser's native Blob URL loader.
class ModuleBlob extends Blob {
  readonly source: string;
  constructor(parts: string[], options: BlobPropertyBag) {
    super(parts, options);
    this.source = parts.join("");
  }
}

const issue = vi.fn((blob: ModuleBlob) => `data:${blob.type},${encodeURIComponent(blob.source)}`);
const revoke = vi.fn();

beforeEach(() => {
  vi.stubGlobal("Blob", ModuleBlob);
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = issue;
    static revokeObjectURL = revoke;
  });
  vi.stubGlobal(SANDBOX_EXTERNALS_GLOBAL, { react: { createElement } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("renders a loaded component with the frame's React and releases the module URL", async () => {
  const View = await loadModule(`
    import { createElement as h } from "react";
    export default ({ name }) => h("strong", null, name);
  `);
  expect(render(createElement(View, { name: "Tank" })).getByText("Tank")).toBeVisible();
  expect(issue).toHaveBeenCalledOnce();
  expect(revoke).toHaveBeenCalledExactlyOnceWith(issue.mock.results[0].value);
});

it.each([
  ["export const label = 'Tank'", "Module does not export a default component"],
  ["export default 42", "Module default export is not a valid React component"],
  ["throw new Error('missing config')", "missing config"],
])("releases the module URL on failure and reports %s", async (source, message) => {
  await expect(loadModule(source)).rejects.toThrow(message);
  expect(issue).toHaveBeenCalledOnce();
  expect(revoke).toHaveBeenCalledExactlyOnceWith(issue.mock.results[0].value);
});
