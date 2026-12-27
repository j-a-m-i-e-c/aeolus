import { createContext, useContext } from "react";
import type { TabResourcesConfig } from "../../lib/tab-resources";

export interface TabView {
  tabId: string;
  name: string;
  resources?: TabResourcesConfig;
}

export const TabViewContext = createContext<TabView | null>(null);

export function useTabView() {
  return useContext(TabViewContext);
}
