import { useDataStoreStore } from "../../store/data-store-store";

// A conflict can move the operator between setup and settings. Show the
// proposal on either screen without putting it back into the current limits.
export function StorageConflict() {
  const write = useDataStoreStore(s => s.configWrite);
  const read = useDataStoreStore(s => s.configRead);
  if (write?.status !== "conflict") return null;
  const { maxStorageMb, maxCollections, maxRecordsPerCollection } = write.changes;
  const proposal = [
    maxStorageMb !== undefined && `${maxStorageMb} MB`,
    maxRecordsPerCollection !== undefined && `${maxRecordsPerCollection} records per collection`,
    maxCollections !== undefined && `${maxCollections} collections`,
  ].filter(Boolean).join(", ");
  return (
    <p role="alert" className="text-xs text-amber-300">
      Storage settings changed. Your proposal ({proposal}) was not applied.{" "}
      {read === "ready" && "Review the current settings before making another change."}
    </p>
  );
}
