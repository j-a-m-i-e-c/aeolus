import { Link } from "react-router-dom";
import { useTabPermission } from "../../hooks/useTabPermission";
import { PUBLIC_DEMO } from "../../lib/env";
import type { PaneConfig } from "../../types/dashboard";

// A saved dashboard may still contain this pane. Keep its layout while
// leaving live connector lists and setup sessions on the pinned page.
export function ConnectorsPane(_props: { config: PaneConfig }) {
  const { canRead } = useTabPermission("default-connectors");
  return (
    <div className="space-y-2 p-4 text-sm text-secondary">
      <p>Connector setup and bridge changes affect the whole installation.</p>
      {canRead || PUBLIC_DEMO
        ? <Link className="inline-block py-2 text-primary underline" to="/connectors">Open Connectors</Link>
        : <p>Ask an admin to check connector settings.</p>}
    </div>
  );
}
