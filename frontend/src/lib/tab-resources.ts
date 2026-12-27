import { request } from "./api-client";
import { createMutationId, rememberLocalMutation } from "./mutation-id";

export interface TabResourcesConfig {
  deviceIds: string[];
  projectIds: string[];
  homeProjectIds: string[];
  collections: { name: string; generation: number }[];
  warnings: { deviceId: string; field: string; seconds: number }[];
}

export interface TabInventory {
  projects: {
    id: string; name: string; enabled: boolean; ownerTabId: string | null;
    unrestricted: boolean; tabIds: string[]; trigger: string;
    bindings: { role: string; deviceId: string }[];
    lan: boolean; published: boolean; consumerIds: string[]; clientIds: string[];
  }[];
  devices: { id: string; name: string; tabIds: string[] }[];
  collections: { name: string; generation: number | null; tabIds: string[] }[];
}

export function fetchTabInventory(): Promise<TabInventory> {
  return request<TabInventory>("/api/layout/inventory", { cache: "no-store" });
}

export async function saveTabResources(
  tabId: string, resources: TabResourcesConfig | null, revision: number,
): Promise<{ revision: number }> {
  const mutationId = createMutationId();
  rememberLocalMutation(mutationId);
  const result = await request<{ revision: number }>("/api/layout/resources", {
    method: "PUT",
    headers: { "If-Match": `"${revision}"`, "X-Aeolus-Mutation-Id": mutationId },
    body: JSON.stringify({ tabId, resources }),
  });
  if (result?.revision !== revision + 1) throw new Error("Could not confirm the saved tab. Check it before trying again.");
  return result;
}
