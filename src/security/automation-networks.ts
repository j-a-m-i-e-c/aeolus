import { BlockList, isIPv4 } from "node:net";
import os from "node:os";
import type { AddressPolicy } from "./guarded-request.js";
import { PUBLIC_ONLY_POLICY } from "./outbound-http.js";

const MAX_NETWORKS = 32;

/** Return a network address only when the entire range fits inside RFC 1918. */
function privateNetwork(address: string, prefix: number): string | undefined {
  if (!isIPv4(address) || !Number.isInteger(prefix) || prefix > 32) return undefined;
  const octets = address.split(".").map(Number);
  const [a, b] = octets;
  const privateRange = (a === 10 && prefix >= 8)
    || (a === 172 && b >= 16 && b <= 31 && prefix >= 12)
    || (a === 192 && b === 168 && prefix >= 16);
  if (!privateRange) return undefined;

  const ip = octets.reduce((value, octet) => value * 256 + octet, 0);
  const network = ip & (-1 << (32 - prefix));
  const base = [24, 16, 8, 0].map(shift => (network >>> shift) & 255).join(".");
  return `${base}/${prefix}`;
}

export function parseAutomationNetworks(networks: readonly string[]): string[] {
  if (networks.length > MAX_NETWORKS) throw new Error(`Choose at most ${MAX_NETWORKS} networks.`);
  const result = new Set<string>();
  for (const cidr of networks) {
    const [address, bits] = cidr.split("/");
    const network = privateNetwork(address, Number(bits));
    if (!network) throw new Error("Enter a private IPv4 network such as 192.168.1.0/24.");
    if (network !== cidr) throw new Error(`Use the network address ${network}.`);
    result.add(network);
  }
  return [...result];
}

function interfaces(): ReturnType<typeof os.networkInterfaces> {
  try {
    return os.networkInterfaces();
  } catch {
    // Without the host's addresses we cannot safely grant local access.
    return {};
  }
}

/** Suggestions are just choices in the admin form. Never grant them automatically. */
export function suggestedAutomationNetworks(): string[] {
  const result = new Set<string>();
  for (const [name, entries] of Object.entries(interfaces())) {
    if (/^(?:docker|veth|br-|virbr|vboxnet|vmnet|podman|cni|tun|tap|utun|wg\d|tailscale)/i.test(name)) continue;
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== "IPv4" || !entry.cidr) continue;
      const network = privateNetwork(entry.address, Number(entry.cidr.split("/")[1]));
      if (network) result.add(network);
    }
  }
  return [...result].slice(0, MAX_NETWORKS);
}

/** Build for one authorised Logic request. Check every interface, including hidden suggestions. */
export function automationNetworkPolicy(networks: readonly string[]): AddressPolicy {
  if (!networks.length) return PUBLIC_ONLY_POLICY;
  const lan = new BlockList();
  for (const cidr of parseAutomationNetworks(networks)) {
    const [address, bits] = cidr.split("/");
    lan.addSubnet(address, Number(bits));
  }
  const host = new BlockList();
  let hasExternalIPv4 = false;
  for (const entries of Object.values(interfaces())) {
    for (const entry of entries ?? []) {
      host.addAddress(entry.address, entry.family === "IPv4" ? "ipv4" : "ipv6");
      if (!entry.internal && entry.family === "IPv4") hasExternalIPv4 = true;
    }
  }

  function allowResolved(addresses: readonly string[]): boolean {
    if (!addresses.length) return false;
    if (addresses.some(ip => host.check(ip, isIPv4(ip) ? "ipv4" : "ipv6"))) return false;
    // A single name must be entirely public or entirely on approved private networks.
    return PUBLIC_ONLY_POLICY.allowResolved(addresses)
      || (hasExternalIPv4 && addresses.every(ip => isIPv4(ip) && lan.check(ip)));
  }
  return { allowLiteral: ip => allowResolved([ip]), allowResolved };
}
