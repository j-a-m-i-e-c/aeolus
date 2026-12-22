// frontend/src/components/events/bindings-access.ts — when an editor host offers the admin
// bindings view (F3-E3 S2): a saved automation, a real admin, never the public demo. The
// server refuses the subscription API to everyone else regardless; this keeps the view from
// being offered where it can only fail.
import type { BindingsProps } from "./BindingsSection";

export function bindingsFor(
  automationId: string | null | undefined,
  { isAdmin, publicDemo, unsavedChanges }: { isAdmin: boolean; publicDemo: boolean; unsavedChanges: boolean },
): BindingsProps | undefined {
  if (!automationId || !isAdmin || publicDemo) return undefined;
  return { automationId, unsavedChanges };
}
