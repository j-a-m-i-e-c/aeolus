// frontend/src/pages/data-store/CollectionDetail.tsx — Detail view with chart, record table, and management controls

import { useEffect, useId, useRef, useState, type Ref } from "react";
import {
  ArrowLeft,
  Download,
  Pencil,
  Trash2,
  X,
  Check,
} from "lucide-react";
import {
  useDataStoreStore,
  type CollectionMetadata,
  CHART_MAX_POINTS,
  RECORDS_PAGE_SIZE,
} from "../../store/data-store-store";
import { TimeSeriesChart } from "./TimeSeriesChart";
import { RecordTable } from "./RecordTable";
import { useCollectionExport } from "./useCollectionExport";
import { useReadOnlyDemo } from "../../hooks/useReadOnlyDemo";

interface Navigation {
  backRef?: Ref<HTMLButtonElement>;
  onBack?: () => void;
}

export function CollectionDetail(navigation: Navigation) {
  const collection = useDataStoreStore(s => s.collections.find(c => c.name === s.selectedCollection));
  if (!collection) return null;
  // Keep drafts with their collection, including across live record-count updates.
  return <Detail key={`${collection.name}:${collection.generation ?? collection.createdAt}`} collection={collection} {...navigation} />;
}

function Detail({ collection, backRef, onBack }: { collection: CollectionMetadata } & Navigation) {
  const readOnly = useReadOnlyDemo();
  const selectedCollection = collection.name;
  const { exportCsv, status: exportStatus } = useCollectionExport(collection);
  const write = useDataStoreStore(s => s.collectionWrites.get(selectedCollection));
  const changeCollection = useDataStoreStore(s => s.changeCollection);
  const refreshing = useDataStoreStore(s => s.removedDuringList !== null);
  const selectCollection = useDataStoreStore((s) => s.selectCollection);
  const fetchCollections = useDataStoreStore((s) => s.fetchCollections);
  const fetchRecords = useDataStoreStore((s) => s.fetchRecords);
  const fetchChartRecords = useDataStoreStore((s) => s.fetchChartRecords);
  const records = useDataStoreStore((s) => s.records);
  const recordsTotal = useDataStoreStore((s) => s.recordsTotal);
  const recordsLoading = useDataStoreStore((s) => s.recordsLoading);
  const page = useDataStoreStore((s) => s.recordsPage);
  const setPage = useDataStoreStore((s) => s.setRecordsPage);
  const chartRecords = useDataStoreStore((s) => s.chartRecords);
  const chartTotal = useDataStoreStore((s) => s.chartTotal);
  const chartSampling = useDataStoreStore((s) => s.chartSampling);
  const chartLoading = useDataStoreStore((s) => s.chartLoading);
  const timeRange = useDataStoreStore((s) => s.timeRange);

  const [showEdit, setShowEdit] = useState(false);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const deleteWarning = useId();
  const [deleteTarget, setDeleteTarget] = useState<CollectionMetadata | null>(null);
  const deleteChanged = deleteTarget !== null && deleteTarget.revision !== collection.revision;
  const showDeleteConfirm = deleteTarget !== null && !deleteChanged;
  // Untouched or reverted fields track the latest metadata. A description
  // edit must never reapply an old retention policy, or vice versa.
  const stored = { description: collection.description ?? "", retention: collection.retentionDays?.toString() ?? "" };
  const [draft, setDraft] = useState<Partial<typeof stored>>({});
  const [editRevision, setEditRevision] = useState(collection.revision);
  const hasDraft = draft.description !== undefined || draft.retention !== undefined;
  const staleDraft = hasDraft && editRevision !== collection.revision;
  const edit = (field: keyof typeof stored, value: string) => {
    if (!hasDraft) setEditRevision(collection.revision);
    setDraft(current => ({ ...current, [field]: value === stored[field] ? undefined : value }));
  };
  const description = draft.description?.trim();
  const retentionDays = draft.retention ? Number(draft.retention) : null;
  const patch = {
    ...(description !== undefined && description !== stored.description && { description }),
    ...(draft.retention !== undefined && retentionDays !== collection.retentionDays && { retentionDays }),
  };
  const pending = write?.status === "pending";
  const locked = pending || write?.needsRefresh;
  const saving = pending && write.action === "save";
  const deleting = pending && write.action === "delete";

  const pageSize = RECORDS_PAGE_SIZE;

  // The observations table browses raw records one page at a time.
  useEffect(() => {
    if (selectedCollection) {
      void fetchRecords(selectedCollection, {
        from: timeRange,
        limit: pageSize,
        offset: page * pageSize,
      });
    }
  }, [selectedCollection, timeRange, page, pageSize, fetchRecords]);

  // The chart visualises the whole selected range. It deliberately does not depend
  // on `page`: the graph's dataset is the time range, not a table page. `maxPoints`
  // rather than `limit` is what makes the points span the range instead of clustering
  // at its newest edge.
  useEffect(() => {
    if (selectedCollection) {
      void fetchChartRecords(selectedCollection, {
        from: timeRange,
        maxPoints: CHART_MAX_POINTS,
      });
    }
  }, [selectedCollection, timeRange, fetchChartRecords]);

  const handleBack = () => {
    onBack?.();
    selectCollection(null);
  };

  const cancelDelete = () => {
    if (pending) return;
    setDeleteTarget(null);
    deleteButton.current?.focus();
  };

  const handleSaveEdit = async () => {
    if (!staleDraft && await changeCollection(collection, patch)) {
      setDraft({});
      setShowEdit(false);
    }
  };

  const handleDelete = async () => {
    if (showDeleteConfirm) await changeCollection(deleteTarget, "delete");
    setDeleteTarget(null);
  };

  return (
    <div className="space-y-4">
      {/* Way out of the detail view. A bare arrow tucked against the title reads
          as decoration, so this is a labelled control on its own row where the
          eye lands before the collection name. */}
      <button
        ref={backRef}
        onClick={handleBack}
        className="inline-flex items-center gap-2 text-[#BFE8FF] hover:text-white bg-[#3BA4FF]/10 hover:bg-[#3BA4FF]/20 border border-[#3BA4FF]/35 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors shadow-sm"
      >
        <ArrowLeft size={14} />
        All collections
      </button>

      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-semibold text-[#E6EDF3]">
            {collection.name}
          </h2>
          {collection.description && (
            <p className="text-xs text-[#6B7785]">{collection.description}</p>
          )}
        </div>

        {!readOnly && (
          <div className="flex items-center gap-2">
            <button
              onClick={() => { void exportCsv(); }}
              disabled={exportStatus === "pending"}
              className="flex items-center gap-1.5 text-[#9AA6B2] hover:text-[#E6EDF3] border border-[#30363D] rounded-lg px-3 py-1.5 text-xs transition-colors"
            >
              <Download size={12} />
              {exportStatus === "pending" ? "Exporting…" : "Export CSV"}
            </button>
            <button
              disabled={locked}
              onClick={() => setShowEdit(!showEdit)}
              className="flex items-center gap-1.5 text-[#9AA6B2] hover:text-[#E6EDF3] border border-[#30363D] rounded-lg px-3 py-1.5 text-xs transition-colors"
            >
              <Pencil size={12} />
              Edit
            </button>
            <button
              disabled={locked}
              ref={deleteButton}
              aria-expanded={showDeleteConfirm}
              onClick={() => setDeleteTarget(collection)}
              className="flex items-center gap-1.5 text-[#EF4444] hover:text-[#EF4444]/80 border border-[#30363D] rounded-lg px-3 py-1.5 text-xs transition-colors"
            >
              <Trash2 size={12} />
              Delete
            </button>
          </div>
        )}
      </div>

      {!readOnly && exportStatus === "busy" && (
        <p role="alert" className="text-xs text-amber-400">Another CSV export is in progress. Try again when it finishes.</p>
      )}
      {!readOnly && exportStatus === "error" && (
        <p role="alert" className="text-xs text-red-400">Could not export CSV. Try again.</p>
      )}

      {!readOnly && !pending && (staleDraft || deleteChanged || write?.status === "conflict") && (
        <div role="alert" className="text-xs text-amber-300">
          This collection changed. Review the latest details before making another change.
          {!locked && (
            <p className="break-words">
              Current values · {collection.description || "No description"} ·{" "}
              {collection.retentionDays === null ? "Keep forever" : `Keep for ${collection.retentionDays} days`}
            </p>
          )}
          {staleDraft && showEdit && (
            <button className="underline" disabled={locked} onClick={() => {
              setEditRevision(collection.revision);
              setDeleteTarget(null);
            }}>Keep edits for review</button>
          )}
        </div>
      )}
      {!readOnly && write && (write.status !== "conflict" || write.needsRefresh) && (
        <div role={pending || (write.status === "confirmed" && refreshing) ? "status" : "alert"} className="text-xs text-amber-300">
          {pending && (saving ? "Saving changes…" : "Deleting collection…")}
          {write.status === "forbidden" && `You do not have permission to ${write.action} this collection.`}
          {write.status === "refused" && `The server refused to ${write.action} this collection.`}
          {write.status === "confirmed" && "Changes saved."}
          {write.status === "unknown" && (
            <>
              Could not confirm the {write.action === "delete" ? "deletion" : "save"}. Check the collection before trying again.
              {!write.needsRefresh && write.action === "save" && (
                <p className="break-words">
                  Last server values · {collection.description || "No description"} ·{" "}
                  {collection.retentionDays === null ? "Keep forever" : `Keep for ${collection.retentionDays} ${collection.retentionDays === 1 ? "day" : "days"}`}
                </p>
              )}
            </>
          )}
          {write.needsRefresh && (refreshing ? " Refreshing collections…" : (
            <>
              {" "}Could not refresh the collection list.{" "}
              <button className="underline" onClick={() => { void fetchCollections(); }}>Refresh collections</button>
            </>
          ))}
        </div>
      )}

      {/* Edit panel */}
      {!readOnly && showEdit && (
        <div className="bg-[#161B22] border border-[#30363D] rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold text-[#E6EDF3]">
              Edit Collection
            </h3>
            <button
              aria-label="Close editor"
              disabled={pending}
              onClick={() => setShowEdit(false)}
              className="text-[#6B7785] hover:text-[#E6EDF3]"
            >
              <X size={14} />
            </button>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="text-[10px] text-[#6B7785] uppercase tracking-wider block">
                Description
              </label>
              <input
                type="text"
                aria-label="Description"
                disabled={pending}
                value={draft.description ?? stored.description}
                onChange={(e) => edit("description", e.target.value)}
                className="w-full text-sm bg-[#0D1117] border border-[#30363D] rounded-lg px-3 py-2 text-[#E6EDF3] focus:outline-none focus:border-primary transition-colors"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[10px] text-[#6B7785] uppercase tracking-wider block">
                Retention (days, empty = forever)
              </label>
              <input
                type="number"
                aria-label="Retention (days, empty = forever)"
                disabled={pending}
                value={draft.retention ?? stored.retention}
                onChange={(e) => edit("retention", e.target.value)}
                min={1}
                className="w-full text-sm bg-[#0D1117] border border-[#30363D] rounded-lg px-3 py-2 text-[#E6EDF3] focus:outline-none focus:border-primary transition-colors"
              />
            </div>
          </div>
          <button
            onClick={() => { void handleSaveEdit(); }}
            disabled={locked || showDeleteConfirm || staleDraft || Object.keys(patch).length === 0}
            className="flex items-center gap-1.5 bg-primary hover:bg-primary/90 text-white rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50"
          >
            {saving ? (
              <div className="w-3 h-3 border-2 border-white/30 border-t-white rounded-full animate-spin" />
            ) : (
              <Check size={12} />
            )}
            Save
          </button>
        </div>
      )}

      {/* Delete confirmation */}
      {!readOnly && showDeleteConfirm && (
        <div
          className="bg-[#EF4444]/5 border border-[#EF4444]/20 rounded-xl p-4 space-y-3"
          onKeyDown={event => { if (event.key === "Escape") cancelDelete(); }}
        >
          <p id={deleteWarning} className="text-sm text-[#E6EDF3]">
            Are you sure you want to delete{" "}
            <span className="font-semibold">{collection.name}</span>? This will
            permanently remove all {collection.recordCount.toLocaleString()}{" "}
            records.
          </p>
          <div className="flex items-center gap-2">
            <button
              aria-describedby={deleteWarning}
              onClick={() => { void handleDelete(); }}
              disabled={locked}
              className="flex items-center gap-1.5 bg-[#EF4444] hover:bg-[#EF4444]/90 text-white rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50"
            >
              {deleting ? (
                <div className="w-3 h-3 border-2 border-white/30 border-t-white rounded-full animate-spin" />
              ) : (
                <Trash2 size={12} />
              )}
              Delete Forever
            </button>
            <button
              autoFocus
              aria-describedby={deleteWarning}
              disabled={pending}
              onClick={cancelDelete}
              className="text-[#9AA6B2] hover:text-[#E6EDF3] border border-[#30363D] rounded-lg px-3 py-1.5 text-xs transition-colors"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Time-series chart — its own range-scoped dataset, not the table page */}
      <TimeSeriesChart
        records={chartRecords}
        total={chartTotal}
        sampling={chartSampling}
        loading={chartLoading}
      />

      {/* Record table */}
      <RecordTable
        records={records}
        total={recordsTotal}
        loading={recordsLoading}
        page={page}
        pageSize={pageSize}
        onPageChange={setPage}
      />
    </div>
  );
}
