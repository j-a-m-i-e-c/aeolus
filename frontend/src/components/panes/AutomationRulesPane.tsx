// frontend/src/components/panes/AutomationRulesPane.tsx — Pane wrapper for AutomationsPage

import { useTabPermission } from "../../hooks/useTabPermission";
import { useReadOnlyDemo } from "../../hooks/useReadOnlyDemo";
import { useTabView } from "../tabs/tab-view";
import type { PaneConfig } from "../../types/dashboard";
import { AutomationsPage } from "../AutomationsPage";

interface Props {
  config: PaneConfig;
}

export function AutomationRulesPane({ config: _config }: Props) {
  const view = useTabView();
  const { canInteract } = useTabPermission(view?.tabId ?? null);
  const readOnly = useReadOnlyDemo() || (!!view && !canInteract);
  return <AutomationsPage key={JSON.stringify([view?.tabId, readOnly])} view={view} readOnly={readOnly} />;
}
