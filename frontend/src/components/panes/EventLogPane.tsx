// frontend/src/components/panes/EventLogPane.tsx — Pane wrapper for EventLog

import { useTabView } from "../tabs/tab-view";
import type { PaneConfig } from "../../types/dashboard";
import { EventLog } from "../EventLog";

interface Props {
  config: PaneConfig;
}

export function EventLogPane({ config: _config }: Props) {
  const view = useTabView();
  return <EventLog key={view?.tabId} local={!!view} projectIds={view?.resources?.projectIds} />;
}
