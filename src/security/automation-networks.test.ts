import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { automationNetworkPolicy, parseAutomationNetworks, suggestedAutomationNetworks } from "./automation-networks.js";
import { guardedLookup } from "./guarded-request.js";
import { PUBLIC_ONLY_POLICY } from "./outbound-http.js";

afterEach(() => { vi.restoreAllMocks(); });

function ipv4(address: string, prefix = 24): os.NetworkInterfaceInfoIPv4 {
  return {
    family: "IPv4", address, internal: false, mac: "00:00:00:00:00:00",
    cidr: `${address}/${prefix}`, netmask: prefix === 23 ? "255.255.254.0" : "255.255.255.0",
  };
}

describe("approved automation networks", () => {
  it("keeps unique, network-aligned CIDRs within private IPv4 address space", () => {
    const networks = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "172.31.248.0/21", "10.0.1.2/32"];
    expect(parseAutomationNetworks([...networks, networks[0]])).toEqual(networks);
    expect(parseAutomationNetworks([])).toEqual([]);
    expect(() => parseAutomationNetworks(Array(33).fill(networks[0]))).toThrow(/32/);
  });

  it.each([
    "", "example.test/24", "10.0.0.1", "10.000.0.0/24", "10.0.0.0/024", "10.0.0.0/24/0",
    "10.0.0.0/33", "192.168.256.0/24", "0.0.0.0/0", "10.0.0.0/7", "172.16.0.0/11",
    "172.15.0.0/16", "172.32.0.0/16", "192.168.0.0/15", "192.169.0.0/16",
    "169.254.0.0/16", "127.0.0.0/8", "fc00::/7", "100.64.0.0/10", "8.8.8.0/24",
  ])("rejects invalid or non-private ranges including %j", value => {
    expect(() => parseAutomationNetworks(["192.168.0.0/24", value])).toThrow();
  });

  it("rejects a host address and suggests the network boundary", () => {
    expect(() => parseAutomationNetworks(["192.168.7.128/23"])).toThrow("192.168.6.0/23");
  });

  it("suggests private networks using the interface prefix and omits virtual or internal interfaces", () => {
    vi.spyOn(os, "networkInterfaces").mockReturnValue({
      eth0: [ipv4("192.168.3.100", 23), ipv4("8.8.8.8")],
      wlan0: [ipv4("192.168.2.50", 23), ipv4("172.31.1.5")],
      docker0: [ipv4("172.17.0.1")],
      "br-fedcba": [ipv4("172.18.0.1")],
      other: [{ ...ipv4("10.0.1.2"), internal: true }, { ...ipv4("10.0.2.2"), cidr: null }],
      down: undefined,
    });
    expect(suggestedAutomationNetworks()).toEqual(["192.168.2.0/23", "172.31.1.0/24"]);
  });
});

describe("Logic HTTP destinations", () => {
  it("allows every approved device except addresses belonging to the host", () => {
    const host = vi.spyOn(os, "networkInterfaces").mockReturnValue({
      eth0: [ipv4("192.168.1.2")],
      docker0: [ipv4("172.17.0.1")],
      down: undefined,
      eth1: [{
        family: "IPv6", address: "2606:4700:4700::1111", scopeid: 0, internal: false,
        cidr: "2606:4700:4700::1111/64", netmask: "ffff:ffff:ffff:ffff::", mac: "00:00:00:00:00:00",
      }],
    });
    const networks = ["192.168.1.0/24", "172.17.0.0/16"];
    const policy = automationNetworkPolicy(networks);
    expect(policy.allowLiteral("192.168.1.45")).toBe(true);
    expect(policy.allowResolved(["192.168.1.45", "172.17.25.10"])).toBe(true);
    expect(policy.allowResolved(["8.8.8.8", "2001:4860:4860::8888"])).toBe(true);
    for (const ip of [
      "192.168.1.2", "172.17.0.1", "2606:4700:4700::1111", "192.168.2.45", "10.0.0.1",
      "127.0.0.1", "::1", "0.0.0.0", "169.254.169.254", "224.0.0.1", "100.64.0.1",
      "255.255.255.255", "fd12::2", "fe80::1", "::ffff:192.168.1.45", "::ffff:c0a8:12d",
    ]) {
      expect(policy.allowLiteral(ip), ip).toBe(false);
      expect(policy.allowResolved(["192.168.1.45", ip]), ip).toBe(false);
    }
    expect(policy.allowResolved([])).toBe(false);
    host.mockReturnValue({ eth0: [ipv4("192.168.1.45")] });
    expect(automationNetworkPolicy(networks).allowLiteral("192.168.1.45")).toBe(false);
  });

  it("refuses mixed public and private DNS answers before address family selection", () => {
    vi.spyOn(os, "networkInterfaces").mockReturnValue({ eth0: [ipv4("10.0.0.1")] });
    const policy = automationNetworkPolicy(["10.0.0.0/24"]);
    const lookup = guardedLookup(policy, (_name, done) => done(null, [
      { address: "10.0.0.4", family: 4 }, { address: "2001:4860:4860::8888", family: 6 },
    ]));
    const result = vi.fn();
    lookup("device.test", { family: 4 }, result);
    expect(result).toHaveBeenCalledWith(expect.objectContaining({ code: "EAEOLUS_ADDRESS_REFUSED" }), "", 0);
  });

  it("keeps public access working without networks or when interface enumeration fails", () => {
    const host = vi.spyOn(os, "networkInterfaces").mockImplementation(() => { throw new Error("restricted"); });
    expect(automationNetworkPolicy([])).toBe(PUBLIC_ONLY_POLICY);
    expect(host).not.toHaveBeenCalled();
    expect(suggestedAutomationNetworks()).toEqual([]);
    const policy = automationNetworkPolicy(["10.0.0.0/8"]);
    expect(policy.allowLiteral("10.0.0.2")).toBe(false);
    expect(policy.allowLiteral("8.8.8.8")).toBe(true);
  });
});
