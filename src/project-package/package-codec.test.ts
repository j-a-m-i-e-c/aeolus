// src/project-package/package-codec.test.ts — the portable package is validated as
// untrusted input before anything else reads it, and carries source only.
import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  decodeProjectPackage,
  documentDigest,
  encodeProjectPackage,
  MAX_PACKAGE_BYTES,
  PACKAGE_FORMAT,
  parseDeclarations,
  ProjectPackageError,
  type PackageDocument,
  type PackageInput,
} from "./package-codec.js";
import { MAX_PROJECT_FILE_BYTES, MAX_PROJECT_FILES } from "../automations/automation-project.js";
import { hashSources } from "../project-api/api-compiler.js";

const ROUTES = JSON.stringify({
  version: 1,
  routes: [{ id: "level", method: "GET", path: "/level", handler: "level", response: { type: "object", properties: { level: { type: "number" } }, required: ["level"], additionalProperties: false } }],
});

function input(overrides: Partial<PackageInput> = {}): PackageInput {
  return {
    package: { id: "com.example.tank-monitor", name: "Tank monitor", version: "1.2.0", description: "Watches a tank and runs its pump" },
    project: {
      files: [
        { path: "logic/index.ts", content: "export default async function run() { log.info(\"tick\"); }\n" },
        { path: "ui/index.tsx", content: "export default function Panel() { return null; }\n" },
        { path: "api/routes.json", content: ROUTES },
        { path: "api/handlers.ts", content: "export function level() { return { level: 1 }; }\n" },
        { path: "lib/units.ts", content: "export const LITRES = \"L\";\n" },
      ],
    },
    trigger: { type: "mqtt", topic: "sensor/tank/#" },
    requirements: {
      roles: [
        { name: "pump", description: "The pump that fills the tank", deviceType: "pump", capabilities: ["on/off"] },
        { name: "level-sensor", capabilities: [], optional: true },
      ],
      connectors: ["aeolus-remote"],
    },
    ...overrides,
  };
}

const encoded = () => encodeProjectPackage(input());
const parse = (textForm: string) => JSON.parse(textForm) as PackageDocument & Record<string, unknown>;
/** Re-serialise an edited document with fresh checksums, so only the edit is under test. */
function resealed(edit: (doc: Record<string, unknown>) => void): string {
  const doc = parse(encoded()) as unknown as Record<string, unknown>;
  edit(doc);
  const document = doc as unknown as PackageDocument;
  if (Array.isArray(document.project?.files)) {
    document.integrity.files = hashSources(document.project.files.map(({ path, content }) => ({ path, content })));
  }
  document.integrity.document = documentDigest(document);
  return JSON.stringify(doc);
}
const problemsOf = (textForm: unknown) => {
  const result = decodeProjectPackage(textForm);
  if (result.ok) throw new Error("expected the package to be refused");
  return result.problems;
};
const messages = (textForm: unknown) => problemsOf(textForm).map((p) => `${p.at ?? ""}: ${p.message}`).join("\n");

describe("encoding", () => {
  it("round-trips, and summarises without compiling anything", () => {
    const result = decodeProjectPackage(encoded());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.summary).toEqual({
      id: "com.example.tank-monitor", name: "Tank monitor", version: "1.2.0",
      fileCount: 5, sourceBytes: expect.any(Number), hasUi: true, declaresApi: true, apiRoutes: ["level"],
      trigger: { type: "mqtt", topic: "sensor/tank/#" },
      roles: input().requirements!.roles, connectors: ["aeolus-remote"],
    });
    expect(result.document.project.files.map((f) => f.path)).toEqual(["api/handlers.ts", "api/routes.json", "lib/units.ts", "logic/index.ts", "ui/index.tsx"]);
  });

  it("is deterministic: the same project gives the same bytes, whatever the file order", () => {
    const reversed = input();
    reversed.project.files = [...reversed.project.files].reverse();
    expect(encodeProjectPackage(reversed)).toBe(encoded());
    expect(encoded().endsWith("}\n")).toBe(true);
  });

  it("carries only source and declarations: no installation identity, state or authority", () => {
    const doc = parse(encoded());
    expect(Object.keys(doc).sort()).toEqual(["format", "formatVersion", "integrity", "package", "project", "requirements", "trigger"]);
    expect(Object.keys(doc.project).sort()).toEqual(["files", "logicEntry", "uiEntry"]);
    for (const absent of ["automationId", "enabled", "revision", "ownerTabId", "authoredUnrestricted", "slug", "grants", "apiKey", "state"]) {
      expect(JSON.stringify(doc)).not.toContain(`"${absent}"`);
    }
  });

  it("defaults the entries as a project save does", () => {
    const noUi = input();
    noUi.project.files = noUi.project.files.filter((f) => f.path !== "ui/index.tsx");
    expect(parse(encodeProjectPackage(noUi)).project).toMatchObject({ logicEntry: "logic/index.ts", uiEntry: null });
    const explicitNoUi = input();
    explicitNoUi.project.uiEntry = null;
    expect(parse(encodeProjectPackage(explicitNoUi)).project.uiEntry).toBeNull();
    const minimal = encodeProjectPackage({ package: { id: "abc", name: "A", version: "0.0.1" }, project: { files: [{ path: "logic/index.ts", content: "" }] }, trigger: { type: "none" } });
    expect(parse(minimal).requirements).toEqual({ roles: [], connectors: [] });
  });

  it("refuses to encode what it would refuse to decode", () => {
    expect(() => encodeProjectPackage(input({ trigger: { type: "cron", cronExpression: "not a schedule" } }))).toThrow(ProjectPackageError);
    try {
      encodeProjectPackage(input({ package: { id: "Bad Id", name: "x", version: "1" } }));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ProjectPackageError);
      expect((error as ProjectPackageError).problems.length).toBeGreaterThan(1);
      expect((error as ProjectPackageError).message).toMatch(/problems in the package/);
    }
  });
});

describe("decoding untrusted text", () => {
  it("refuses non-text, oversized text, invalid JSON, and other formats or versions", () => {
    expect(messages(42)).toMatch(/JSON text document/);
    expect(messages(" ".repeat(MAX_PACKAGE_BYTES + 1))).toMatch(/at most 2 MiB/);
    expect(messages("{not json")).toMatch(/not valid JSON/);
    expect(messages(JSON.stringify({ format: "something-else" }))).toMatch(/Not an Aeolus project package/);
    expect(messages(JSON.stringify({ format: PACKAGE_FORMAT, formatVersion: 2 }))).toMatch(/Unsupported package format version 2/);
    expect(messages("[]")).not.toBe("");
  });

  it.each([
    ["enabled", (d: Record<string, unknown>) => { d.enabled = true; }],
    ["an automation id", (d: Record<string, unknown>) => { d.automationId = "a1"; }],
    ["grants", (d: Record<string, unknown>) => { d.grants = [{ clientId: "c", routeId: "level" }]; }],
    ["an API slug", (d: Record<string, unknown>) => { (d.package as Record<string, unknown>).slug = "tank"; }],
    ["an owner tab", (d: Record<string, unknown>) => { (d.project as Record<string, unknown>).ownerTabId = "t1"; }],
    ["unrestricted authority", (d: Record<string, unknown>) => { (d.requirements as Record<string, unknown>).authoredUnrestricted = true; }],
    ["a device id in a role", (d: Record<string, unknown>) => { ((d.requirements as { roles: Array<Record<string, unknown>> }).roles[0]!).deviceId = "hue-1"; }],
    ["a file mode", (d: Record<string, unknown>) => { ((d.project as { files: Array<Record<string, unknown>> }).files[0]!).mode = 0o755; }],
  ])("refuses a document that carries %s", (_label, edit) => {
    expect(messages(resealed(edit))).toMatch(/Unrecognized key|unrecognized/i);
  });

  it("refuses a __proto__ key rather than merging it", () => {
    const doc = encoded().replace('"format":', '"__proto__": {"polluted": true}, "format":');
    expect(messages(doc)).toMatch(/"__proto__" key/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it.each([
    ["../escape.ts", /escapes its root/],
    ["/abs.ts", /Invalid project path/],
    ["logic\\win.ts", /Invalid project path/],
    ["logic/./dot.ts", /canonical form/],
    ["logic/a.sh", /Unsupported project file type/],
    ["logic/no-extension", /Unsupported project file type/],
  ])("refuses the path %j", (badPath, message) => {
    const doc = resealed((d) => { (d.project as { files: Array<{ path: string; sha256: string; content: string }> }).files.push({ path: badPath, sha256: "0".repeat(64), content: "" }); });
    expect(messages(doc)).toMatch(message);
  });

  it("refuses duplicate, unsorted and missing-entry file lists", () => {
    const files = (d: Record<string, unknown>) => (d.project as { files: Array<{ path: string; sha256: string; content: string }> }).files;
    expect(messages(resealed((d) => { files(d).push({ ...files(d)[0]! }); }))).toMatch(/Duplicate file path/);
    expect(messages(resealed((d) => { files(d).reverse(); }))).toMatch(/sorted by path/);
    expect(messages(resealed((d) => { (d.project as Record<string, unknown>).logicEntry = "logic/main.ts"; }))).toMatch(/Logic entry file not found/);
    expect(messages(resealed((d) => { (d.project as Record<string, unknown>).uiEntry = "ui/other.tsx"; }))).toMatch(/UI entry file not found/);
    expect(messages(resealed((d) => { (d.project as Record<string, unknown>).files = []; }))).toMatch(/project\.files/);
  });

  it("refuses paths that differ only by letter case", () => {
    const value = input();
    value.project.files.push({ path: "lib/Units.ts", content: "export const X = 1;\n" });
    expect(() => encodeProjectPackage(value)).toThrow(/only by letter case/);
  });

  it("enforces the project size limits", () => {
    const big = "x".repeat(MAX_PROJECT_FILE_BYTES + 1);
    expect(messages(resealed((d) => { (d.project as { files: Array<{ content: string }> }).files[0]!.content = big; }))).toMatch(/File exceeds/);
    const many = input();
    many.project.files = Array.from({ length: 5 }, (_, i) => ({ path: `lib/part${i}.ts`, content: "y".repeat(120 * 1024) })).concat({ path: "logic/index.ts", content: "" });
    expect(() => encodeProjectPackage(many)).toThrow(/exceeds 524288 bytes in all/);
    const tooMany = input();
    tooMany.project.files = Array.from({ length: MAX_PROJECT_FILES + 1 }, (_, i) => ({ path: `lib/f${String(i).padStart(3, "0")}.ts`, content: "" }));
    expect(() => encodeProjectPackage(tooMany)).toThrow(ProjectPackageError);
  });

  it("checks a declared API as data: its manifest and handlers file", () => {
    const withFiles = (edit: (files: Array<{ path: string; content: string }>) => void) => {
      const value = input();
      edit(value.project.files);
      return () => encodeProjectPackage(value);
    };
    expect(withFiles((f) => { f.find((x) => x.path === "api/routes.json")!.content = "{ \"version\": 2 }"; })).toThrow(/api\/routes\.json|version/);
    expect(withFiles((f) => { f.splice(f.findIndex((x) => x.path === "api/handlers.ts"), 1); })).toThrow(/Handlers file not found/);
    expect(withFiles((f) => { f.find((x) => x.path === "api/routes.json")!.content = "not json"; })).toThrow(/not valid JSON/);
    const noApi = input();
    noApi.project.files = noApi.project.files.filter((f) => f.path !== "api/routes.json");
    const result = decodeProjectPackage(encodeProjectPackage(noApi));
    expect(result.ok && result.summary).toMatchObject({ declaresApi: false, apiRoutes: [] });
  });

  it.each([
    [{ type: "cron", cronExpression: "*/5 * * * *" }, null],
    [{ type: "cron" }, /valid five-field cron/],
    [{ type: "cron", cronExpression: "*/5 * * * *", topic: "x" }, /cron trigger has no topic/],
    [{ type: "mqtt", cronExpression: "* * * * *" }, /has no cron expression/],
    [{ type: "mqtt" }, null],
    [{ type: "none" }, null],
    [{ type: "none", topic: "x" }, /manual-only trigger has no topic/],
    [{ type: "events", topic: "x" }, /events trigger has no topic/],
    [{ type: "events", cronExpression: "* * * * *" }, /events trigger has no cron expression/],
    [{ type: "shared-state", topic: "site-summary/#" }, null],
    [{ type: "shared-state" }, /required/],
    [{ type: "webhook" }, /trigger\.type|Invalid/],
  ])("trigger %j", (trigger, expected) => {
    const run = () => encodeProjectPackage(input({ trigger: trigger as PackageInput["trigger"] }));
    if (expected === null) expect(() => run()).not.toThrow();
    else expect(() => run()).toThrow(expected);
  });

  it("checks role and connector declarations", () => {
    const roles = (list: unknown) => () => encodeProjectPackage(input({ requirements: { roles: list as never, connectors: [] } }));
    expect(roles([{ name: "pump", capabilities: [] }, { name: "pump", capabilities: [] }])).toThrow(/Duplicate role pump/);
    expect(roles([{ name: "pump", capabilities: ["on/off", "on/off"] }])).toThrow(/repeats a capability/);
    expect(roles([{ name: "Pump", capabilities: [] }])).toThrow(/lowercase/);
    expect(roles([{ name: "pump", capabilities: ["On Off"] }])).toThrow(/capability name/);
    expect(roles(Array.from({ length: 33 }, (_, i) => ({ name: `r${i}`, capabilities: [] })))).toThrow(ProjectPackageError);
    expect(() => encodeProjectPackage(input({ requirements: { roles: [], connectors: ["hue", "hue"] } }))).toThrow(/listed twice/);
  });

  it.each([
    ["an Aeolus API key in a source file", "logic/index.ts", `const KEY = "aeo_0123456789abcdef_${"K".repeat(43)}";`],
    ["a private key in a source file", "lib/units.ts", "const PEM = `-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----`;"],
    ["a private key in a source file (PKCS#8)", "lib/units.ts", "-----BEGIN PRIVATE KEY-----"],
  ])("refuses %s, without echoing it", (_label, file, content) => {
    const value = input();
    value.project.files.find((f) => f.path === file)!.content = content;
    try {
      encodeProjectPackage(value);
      expect.unreachable();
    } catch (error) {
      const problems = (error as ProjectPackageError).problems;
      expect(problems).toEqual([expect.objectContaining({ at: file, message: expect.stringMatching(/must not carry credentials/) })]);
      expect(JSON.stringify(problems)).not.toContain("K".repeat(43));
      expect(JSON.stringify(problems)).not.toContain("MIIB");
    }
  });

  it("refuses a credential pasted into a description", () => {
    const value = input();
    value.package.description = `key aeo_0123456789abcdef_${"Z".repeat(43)}`;
    expect(() => encodeProjectPackage(value)).toThrow(/package\.description|credentials/);
  });

  it("detects any change after export", () => {
    const original = parse(encoded());
    const editedContent = structuredClone(original);
    editedContent.project.files[0]!.content += "// added";
    expect(messages(JSON.stringify(editedContent))).toMatch(/Checksum does not match the file's content/);

    const rehashedFile = structuredClone(editedContent);
    rehashedFile.project.files[0]!.sha256 = "0".repeat(64);
    expect(messages(JSON.stringify(rehashedFile))).toMatch(/Checksum does not match/);

    const metadata = structuredClone(original);
    metadata.package.version = "9.9.9";
    expect(messages(JSON.stringify(metadata))).toMatch(/document checksum does not match/);

    const role = structuredClone(original);
    role.requirements.roles[0]!.capabilities = [];
    expect(messages(JSON.stringify(role))).toMatch(/document checksum/);

    const filesDigest = structuredClone(original);
    filesDigest.integrity.files = "f".repeat(64);
    expect(messages(JSON.stringify(filesDigest))).toMatch(/files checksum does not match/);
  });

  it("accepts a document re-serialised with different whitespace and key order", () => {
    const doc = parse(encoded());
    const reordered = { integrity: doc.integrity, requirements: doc.requirements, trigger: doc.trigger, project: doc.project, package: doc.package, formatVersion: doc.formatVersion, format: doc.format };
    expect(decodeProjectPackage(JSON.stringify(reordered)).ok).toBe(true);
  });

  it("checks metadata", () => {
    const meta = (pkg: Record<string, unknown>) => () => encodeProjectPackage(input({ package: { id: "abc", name: "A", version: "1.0.0", ...pkg } as never }));
    expect(meta({ id: "ab" })).toThrow(ProjectPackageError);
    expect(meta({ id: "com..example" })).toThrow(/dots or hyphens/);
    expect(meta({ name: " padded " })).toThrow(/spaces/);
    expect(meta({ name: "" })).toThrow(ProjectPackageError);
    expect(meta({ version: "1.0" })).toThrow(/MAJOR\.MINOR\.PATCH/);
    expect(meta({ version: "01.0.0" })).toThrow(/MAJOR\.MINOR\.PATCH/);
    expect(meta({ license: "MIT" })).not.toThrow();
  });
});

describe("canonical JSON", () => {
  it("sorts keys at every level, keeps array order and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: undefined } })).toBe('{"a":{"d":[3,{"x":2,"y":1}]},"b":1}');
    expect(canonicalJson("s")).toBe('"s"');
    expect(canonicalJson(null)).toBe("null");
  });
});

describe("declarations on their own", () => {
  const valid = { package: { id: "com.example.tank", name: "Tank", version: "1.0.0" }, requirements: { roles: [{ name: "pump", capabilities: ["on/off"] }], connectors: [] } };

  it("accepts valid metadata and requirements", () => {
    expect(parseDeclarations(valid)).toEqual({ ok: true, value: valid });
  });

  it("applies the decoder's rules: strict keys, patterns, duplicates and credential shapes", () => {
    const problems = (value: unknown) => { const r = parseDeclarations(value); return r.ok ? [] : r.problems.map((p) => p.message).join("\n"); };
    expect(problems({ ...valid, enabled: true })).toMatch(/Unrecognized/i);
    expect(problems({ ...valid, package: { ...valid.package, version: "1" } })).toMatch(/MAJOR/);
    expect(problems({ ...valid, requirements: { roles: [{ name: "pump", capabilities: [] }, { name: "pump", capabilities: [] }], connectors: [] } })).toMatch(/Duplicate role/);
    expect(problems({ ...valid, package: { ...valid.package, description: `aeo_0123456789abcdef_${"Q".repeat(43)}` } })).toMatch(/must not carry credentials/);
    expect(problems(null)).not.toBe("");
  });
});