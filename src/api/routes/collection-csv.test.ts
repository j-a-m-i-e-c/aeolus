import { describe, expect, it } from "vitest";
import { collectionCsv } from "./collection-csv.js";

describe("CSV transfer", () => {
  it("escapes field names, quotes, nested JSON, line breaks, and formula prefixes in sparse rows", async () => {
    const csv = collectionCsv({
      fields: ["=x", "a,b", "nested", "constructor"], tags: ["src", 'a"b'],
      rows: [
        { timestamp: 2, payload: JSON.stringify({ "=x": null, "a,b": "☀\n🌧", nested: { a: 1 } }), tags: '{"src":"@cmd"}' },
        { timestamp: 1, payload: '{"constructor":"ok","=x":-2}', tags: JSON.stringify({ 'a"b': "\t42" }) },
      ],
    }, new AbortController().signal);
    let result = "";
    for await (const chunk of csv) result += chunk;
    expect(result).toBe([
      `timestamp,'=x,"a,b",nested,constructor,tag:src,"tag:a""b"`,
      `2,,"☀\n🌧","{""a"":1}",,'@cmd,`,
      `1,'-2,,,ok,,'\t42`,
      "",
    ].join("\n"));
  });

  it("keeps carriage returns inside one quoted header or cell", async () => {
    const csv = collectionCsv({
      fields: ["line\rbreak"], tags: ["site"],
      rows: [{ timestamp: 1, payload: JSON.stringify({ ["line\rbreak"]: "a\rb" }), tags: JSON.stringify({ site: "\rwest" }) }],
    }, new AbortController().signal);
    let result = "";
    for await (const chunk of csv) result += chunk;
    expect(result).toBe(`timestamp,"line\rbreak",tag:site\n1,"a\rb","'\rwest"\n`);
  });

  it("yields wide rows without expanding the entire CSV before the next read", async () => {
    const controller = new AbortController();
    const fields = Array.from({ length: 4096 }, (_, i) => String(i));
    const rows = Array.from({ length: 180 }, (_, i) => ({
      timestamp: 1000 + i, payload: JSON.stringify({ [i]: "x" }), tags: "{}",
    }));
    const csv = collectionCsv({ fields, tags: [], rows }, controller.signal);
    expect((await csv.next()).value).toBe(["timestamp", ...fields].join(",") + "\n");
    const first = await csv.next();
    expect(first.value).toContain("1000,x" + ",".repeat(4095) + "\n");
    expect(first.value).not.toContain("1179,");
    controller.abort();
    await expect(csv.next()).rejects.toMatchObject({ name: "AbortError" });
  });
});
