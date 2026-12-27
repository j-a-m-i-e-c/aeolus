import assert from "node:assert/strict";
import test from "node:test";
import { checkLinks, checkRoutes, registeredRoutes } from "./check.mjs";

test("resolve relative paths, images, reference definitions and repeated headings", () => {
  const tree = {
    "README.md": [
      "# Home", "[Setup](docs/#start-again-1)", '<img src="docs/a%20b.png">', "[a]: docs/",
      "<!-- [removed](missing) -->", "```md", "[example](missing)", "```",
      "~~~", "[code](missing)", "~~~",
    ].join("\n"),
    "docs/README.md": "## Start `again`!\n## Start again\n[back](../README.md#home)",
    "docs/a b.png": "",
  };
  assert.deepEqual(checkLinks(Object.keys(tree), path => tree[path]), { count: 4, documents: 2, errors: [] });
});

test("headings retain TypeScript type arguments and skip inline HTML formatting", () => {
  const document = [
    "### 5. `actionHandlers: Record<string, ConnectorActionContribution>` (optional)",
    "[Go](#5-actionhandlers-recordstring-connectoractioncontribution-optional)",
    "## <em>Quick</em> [start](#quick-start)",
    "[Back](#quick-start)",
  ].join("\n");
  assert.deepEqual(checkLinks(["example.md"], () => document).errors, []);
});

test("locate broken paths, fragments and malformed encoding in the source", () => {
  const text = "# Title\n[old](#missing)\n![screen](x.png)\n[bad](%XZ)\n[offsite](https://example.com)";
  const { errors } = checkLinks(["page.md"], () => text);
  assert.equal(errors.length, 3);
  for (const [i, error] of errors.entries()) assert.ok(error.startsWith("page.md:" + (i + 2)));
});

test("compare mounted routes in both directions, including local helpers and security references", () => {
  const tree = {
    "src/index.ts": 'app.use("/api", createTestRoutes());',
    "src/api/routes/test.routes.ts": [
      "export function createTestRoutes() {",
      "  const router = Router(); mountAccess(router);",
      '  const p = "/health"; router.get(p, health);',
      '  router.post("/new", save); // router.delete("/comment", ignore);',
      "  return router;",
      "}",
      'function mountAccess(router: Router) { router.put("/access", update); }',
    ].join("\n"),
    "docs/reference/api.md": [
      "| `GET`, `HEAD` | `/api/health` | OK |",
      "| `GET`, `HEAD` | `/api/exposed/v1/:slug/*` | Dynamic |",
      "| `POST` | `/api/removed` | Outdated |",
    ].join("\n"),
    "docs/security/access.md": "| `PUT` | `/api/access` | OK |",
  };
  const result = checkRoutes(Object.keys(tree), path => tree[path]);
  assert.equal(result.count, 3);
  assert.equal(result.errors.length, 2);
  assert.match(result.errors[0], /test\.routes\.ts:4 .*POST \/api\/new/);
  assert.match(result.errors[1], /api\.md:3 .*POST \/api\/removed/);
});

test("unresolved route paths need an explicit decision", () => {
  const routes = "src/api/routes/example.routes.ts";
  assert.throws(() => registeredRoutes([routes], path => path === routes
    ? "function createTestRoutes() { router.get(resolvePath(), handler); }"
    : "app.use(createTestRoutes());"), /example\.routes\.ts:1 unrecognised/);
});
