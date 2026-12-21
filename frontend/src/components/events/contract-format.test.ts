import { describe, expect, it } from "vitest";
import { schemaFields, shortDigest, typeLabel } from "./contract-format";

describe("contract wording", () => {
  it("names a payload type in words", () => {
    expect(typeLabel(undefined)).toBe("any");
    expect(typeLabel({})).toBe("any");
    expect(typeLabel({ type: "number" })).toBe("number");
    expect(typeLabel({ type: ["string", "null"] })).toBe("string or null");
    expect(typeLabel({ type: "array", items: { type: "number" } })).toBe("array of number");
    expect(typeLabel({ type: "array" })).toBe("array of any");
    expect(typeLabel({ type: "string", enum: ["low", "high"] })).toBe("string (one of low, high)");
    expect(typeLabel({ type: "number", enum: [1, 2, 3, 4, 5] })).toBe("number (one of 1, 2, 3, 4, …)");
    expect(typeLabel({ enum: [null] })).toBe("any (one of null)");
    expect(typeLabel({ type: "string", enum: [] })).toBe("string");
  });

  it("lists an object's fields, required first, then by name", () => {
    expect(schemaFields({
      type: "object",
      required: ["levelPercent"],
      properties: {
        tank: { type: "string", description: "Which tank" },
        levelPercent: { type: "number" },
        alarm: { type: "boolean" },
      },
    })).toEqual([
      { name: "levelPercent", type: "number", required: true, description: null },
      { name: "alarm", type: "boolean", required: false, description: null },
      { name: "tank", type: "string", required: false, description: "Which tank" },
    ]);
    expect(schemaFields({ type: "number" })).toEqual([]);
  });

  it("shortens a digest to 12 characters", () => {
    expect(shortDigest("0123456789abcdef0123")).toBe("0123456789ab");
  });
});
