import { expect, it } from "vitest";
import { availableConnectors, connectorErrorText, enabledConnectors, PASSWORD_MASK, setupSteps } from "./connector-config";

it("rejects malformed fields before the catalogue or wizard can render part of the response", () => {
  const field = { id: "mode", label: "Mode", type: "select", options: [{ label: "Auto", value: null }] };
  const metadata = { id: "test", icon: "plug", supportedDeviceTypes: [] };
  expect(() => availableConnectors([{ metadata, configSchema: [field] }])).toThrow("Invalid connector types");
  expect(() => setupSteps([{ id: "first", description: "First" },
    { id: "second", description: "Second", fields: [field] }])).toThrow("Invalid setup steps");
  expect(() => enabledConnectors([{ id: "test", connectorType: "test", icon: "plug", config: {} }]))
    .toThrow("Invalid connector list");
});

it("withholds server details for changed passwords or missing schemas and preserves ordinary errors", () => {
  const schema = [{ id: "token", label: "Token", type: "password" as const, required: true }];
  const refusal = new Error("Server rejected the submitted credentials");
  const hidden = connectorErrorText(refusal, { token: "replacement" }, schema);
  expect(hidden).toContain("Check your settings");
  expect(hidden).not.toContain(refusal.message);
  expect(connectorErrorText(refusal, {})).toBe(hidden);
  expect(connectorErrorText(refusal, { token: PASSWORD_MASK }, schema)).toBe(refusal.message);
  expect(connectorErrorText(null, {}, schema)).toBe("The request failed");
});
