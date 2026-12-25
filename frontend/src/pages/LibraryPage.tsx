// frontend/src/pages/LibraryPage.tsx — the inert Library of imported project packages.
//
// Import inspects a package file first and stores it only when asked. A stored entry is
// a document: nothing in it runs. Installing creates a disabled automation, and enabling
// it is a separate, reviewed step on the activation screen. Admin only, as on the server.
import { useCallback, useEffect, useState } from "react";
import { Package } from "lucide-react";
import { useAuthStore } from "../store/auth-store";
import { PUBLIC_DEMO } from "../lib/env";
import {
  deleteLibraryEntry,
  fetchLibrary,
  fetchLibraryEntry,
  importPackage,
  inspectPackage,
  MAX_PACKAGE_BYTES,
  PackageRequestError,
  readFileText,
  shortDigest,
  type InspectResult,
  type LibraryEntry,
  type LibraryEntryDetail,
  type PackageProblem,
} from "../lib/package-api";
import { Button, CodeBlock, ConfirmDialog, CopyButton, Notice, Section, type ConfirmRequest } from "../components/endpoints/ui";
import { Fact } from "../components/packages/PackageDialog";
import { PackageReport } from "../components/packages/PackageReport";
import { InstallForm } from "../components/packages/InstallForm";
import { useLibraryInstallStore } from "../store/library-install-store";
import { ActivationDialog } from "../components/packages/ActivationDialog";

type Failure = { message: string; problems: PackageProblem[] };

function failureOf(error: unknown, fallback: string): Failure {
  if (error instanceof PackageRequestError) return { message: error.message, problems: error.problems as PackageProblem[] };
  return { message: error instanceof Error ? error.message : fallback, problems: [] };
}

function FailureNotice({ failure }: { failure: Failure }) {
  return (
    <Notice tone="error">
      <p>{failure.message}</p>
      {failure.problems.length > 0 && (
        <ul className="mt-1 list-disc pl-4">
          {failure.problems.map((problem, index) => <li key={index}>{problem.at ? <span className="font-mono">{problem.at}: </span> : null}{problem.message}</li>)}
        </ul>
      )}
    </Notice>
  );
}

const when = (at: number) => new Date(at).toLocaleString();

function ImportSection({ onImported }: { onImported: (entry: LibraryEntry, created: boolean) => void }) {
  const [text, setText] = useState<string | null>(null);
  const [fileName, setFileName] = useState("");
  const [inspection, setInspection] = useState<InspectResult | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState(false);
  const [inputKey, setInputKey] = useState(0);

  const reset = () => { setText(null); setInspection(null); setFailure(null); setFileName(""); setInputKey((key) => key + 1); };

  const choose = async (file: File | undefined) => {
    setInspection(null);
    setFailure(null);
    setText(null);
    if (!file) return;
    setFileName(file.name);
    if (file.size > MAX_PACKAGE_BYTES) {
      setFailure({ message: "This file is larger than 2 MiB, the most a package may be.", problems: [] });
      return;
    }
    setBusy(true);
    try {
      const content = await readFileText(file);
      setText(content);
      setInspection(await inspectPackage(content));
    } catch (error) {
      setFailure(failureOf(error, "The package could not be inspected"));
    } finally {
      setBusy(false);
    }
  };

  const store = async () => {
    if (text === null) return;
    setBusy(true);
    setFailure(null);
    try {
      const imported = await importPackage(text);
      reset();
      onImported(imported.entry, imported.created);
    } catch (error) {
      setFailure(failureOf(error, "The package could not be imported"));
    } finally {
      setBusy(false);
    }
  };

  const conflict = inspection?.library && !inspection.library.sameContent;
  const duplicate = inspection?.library?.sameContent === true;
  return (
    <Section title="Import a package" hint="Inspecting a package checks its format, checksums and that it compiles. Nothing is stored or run until you add it to the Library, and nothing in the Library runs.">
      <div className="space-y-3">
        <label className="block space-y-1">
          <span className="block text-[10px] font-medium uppercase tracking-wider text-[#6B7785]">Package file</span>
          <input
            key={inputKey}
            type="file"
            accept=".json,application/json"
            disabled={busy}
            onChange={(event) => void choose(event.target.files?.[0])}
            className="block text-[11px] text-[#9AA6B2] file:mr-3 file:rounded-md file:border file:border-[#2A3441] file:bg-transparent file:px-2.5 file:py-1.5 file:text-[10px] file:font-semibold file:text-[#E6EDF3]"
          />
        </label>
        {busy && <p className="text-[11px] text-[#6B7785]">Checking {fileName}…</p>}
        {failure && <FailureNotice failure={failure} />}
        {inspection && (
          <div className="space-y-3 rounded-lg border border-[#202A36] p-3">
            <Notice tone="ok">{fileName} verified and compiled. It has not been stored.</Notice>
            <PackageReport summary={inspection.summary} roles={inspection.roles} connectors={inspection.connectors} notices={inspection.notices} />
            {duplicate && <Notice tone="info">The Library already holds this package with the same content. Adding it again changes nothing.</Notice>}
            {conflict && <Notice tone="warn">The Library already holds {inspection.summary.id} {inspection.summary.version} with different content, so it would be refused. The changed package needs a new version.</Notice>}
            <div className="flex gap-2">
              <Button tone="primary" onClick={() => { void store(); }} disabled={busy || !!conflict}>{duplicate ? "Open in Library" : "Add to Library"}</Button>
              <Button onClick={reset} disabled={busy}>Discard</Button>
            </div>
          </div>
        )}
      </div>
    </Section>
  );
}

function InstallSummary({ libraryId }: { libraryId: string }) {
  const attempt = useLibraryInstallStore(s => s.attempts.get(libraryId));
  if (!attempt || attempt.status === "prepared" || attempt.status === "unavailable") return null;
  const label = {
    pending: "Installing", installed: "Installed", refused: "Installation refused for", unknown: "Installation unconfirmed for",
  }[attempt.status];
  return <p role="status" className="text-xs text-[#BFE8FF]">{label} {attempt.request ? `“${attempt.request.name}”` : "this package"}</p>;
}

function EntryDetail({ libraryId, onDeleted, onActivate }: { libraryId: string; onDeleted: () => void; onActivate: (automationId: string) => void }) {
  const installing = useLibraryInstallStore(s => s.attempts.get(libraryId)?.status === "pending");
  const [detail, setDetail] = useState<LibraryEntryDetail | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [file, setFile] = useState(0);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    fetchLibraryEntry(libraryId)
      .then((loaded) => {
        if (loaded?.entry?.id !== libraryId) throw new Error("The requested Library entry could not be verified.");
        if (live) setDetail(loaded);
      })
      .catch((error) => { if (live) setFailure(failureOf(error, "The Library entry could not be loaded")); });
    return () => { live = false; };
  }, [libraryId]);

  const askDelete = () => setConfirm({
    title: "Remove from the Library?",
    body: <p>This deletes the stored package document. Automations already installed from it are not changed.</p>,
    confirmLabel: "Remove",
    destructive: true,
    action: async () => { await deleteLibraryEntry(libraryId); onDeleted(); },
  });

  const runConfirm = async () => {
    if (!confirm) return;
    setBusy(true);
    try {
      await confirm.action();
      setConfirm(null);
    } catch (error) {
      setConfirm(null);
      setFailure(failureOf(error, "The entry could not be removed"));
    } finally {
      setBusy(false);
    }
  };

  const shown = detail?.project.files[file];
  return (
    <>
      {failure && (
        <Section title="Library entry">
          <div className="space-y-2">
            <FailureNotice failure={failure} />
            <Button tone="danger" disabled={installing} onClick={askDelete}>Remove from Library</Button>
          </div>
        </Section>
      )}
      {!detail && !failure && <Section title="Library entry"><p className="text-[11px] text-[#6B7785]">Loading…</p></Section>}
      {detail && (
        <>
          <Section title={`${detail.summary.name} ${detail.summary.version}`} actions={<Button tone="danger" disabled={installing} onClick={askDelete}>Remove from Library</Button>}>
            <div className="space-y-3">
              <dl className="space-y-1">
                <Fact label="Imported">{when(detail.entry.importedAt)} by {detail.entry.importedBy}</Fact>
                <Fact label="Document digest">
                  <span className="inline-flex items-center gap-2">
                    <span className="font-mono" title={detail.entry.digest}>sha256 {shortDigest(detail.entry.digest)}</span>
                    <CopyButton text={detail.entry.digest} label="Copy package digest" />
                  </span>
                </Fact>
              </dl>
              <PackageReport summary={detail.summary} roles={detail.roles} connectors={detail.connectors} notices={detail.notices} />
            </div>
          </Section>
          <Section title="Source" hint="Read-only. This is exactly what installing would create; installed copies can be edited afterwards like any automation.">
            <div className="space-y-2">
              <div className="flex flex-wrap gap-1" role="group" aria-label="Package files">
                {detail.project.files.map((candidate, index) => (
                  <Button key={candidate.path} aria-pressed={index === file} tone={index === file ? "primary" : "quiet"} onClick={() => setFile(index)}>
                    <span className="font-mono">{candidate.path}</span>
                  </Button>
                ))}
              </div>
              {shown && <CodeBlock code={shown.content} copyLabel={`Copy ${shown.path}`} />}
            </div>
          </Section>
          <Section title="Install" hint="Creates a new automation from this package, disabled. It gets its own id, trigger and device bindings; the Library entry is not changed.">
            <InstallForm detail={detail} onActivate={onActivate} />
          </Section>
        </>
      )}
      {confirm && <ConfirmDialog request={confirm} busy={busy} onConfirm={() => void runConfirm()} onCancel={() => setConfirm(null)} />}
    </>
  );
}

export default function LibraryPage() {
  const isAdmin = useAuthStore((s) => s.user?.role) === "admin";
  const [entries, setEntries] = useState<LibraryEntry[] | null>(null);
  const [listFailure, setListFailure] = useState<Failure | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [activating, setActivating] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setEntries(await fetchLibrary());
      setListFailure(null);
    } catch (error) {
      setListFailure(failureOf(error, "The Library could not be loaded"));
    }
  }, []);

  useEffect(() => { if (isAdmin && !PUBLIC_DEMO) void refresh(); }, [isAdmin, refresh]);

  if (PUBLIC_DEMO) {
    return <div className="flex h-full min-h-[60vh] items-center justify-center text-sm text-[#6B7785]">Project packages are not available in the public demo.</div>;
  }
  if (!isAdmin) {
    return <div className="flex h-full min-h-[60vh] items-center justify-center text-sm text-[#6B7785]">Access denied — admin only</div>;
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="mb-1 text-2xl font-bold text-[#E6EDF3]">Library</h1>
        <p className="text-sm text-[#6B7785]">Project packages imported to this installation. Entries are stored documents and never run; installing one creates a disabled automation, and enabling it is a separate, reviewed step.</p>
      </div>
      {message && <Notice tone="ok">{message}</Notice>}
      <div className="overflow-hidden rounded-xl border border-[#2A3441] bg-surface">
        <ImportSection
          onImported={(entry, created) => {
            setMessage(created ? `${entry.name} ${entry.version} was added to the Library. Nothing has been installed.` : `${entry.name} ${entry.version} was already in the Library.`);
            setSelected(entry.id);
            void refresh();
          }}
        />
        <Section title="Stored packages">
          {listFailure && <FailureNotice failure={listFailure} />}
          {entries === null && !listFailure && <p className="text-[11px] text-[#6B7785]">Loading…</p>}
          {entries?.length === 0 && (
            <div className="py-6 text-center text-[#6B7785]">
              <Package size={18} className="mx-auto mb-2" />
              <p className="text-sm">The Library is empty</p>
              <p className="mt-1 text-xs">Import a package file exported from an Aeolus installation.</p>
            </div>
          )}
          {entries && entries.length > 0 && (
            <ul className="divide-y divide-[#202A36]" aria-label="Library entries">
              {entries.map((entry) => (
                <li key={entry.id} className="flex items-center gap-3 py-2">
                  <div className="min-w-0 flex-1">
                    <div className="text-sm text-[#E6EDF3]">{entry.name} <span className="text-[#9AA6B2]">{entry.version}</span></div>
                    <div className="font-mono text-[10px] text-[#6B7785]">{entry.packageId} · sha256 {shortDigest(entry.digest)} · imported {when(entry.importedAt)} by {entry.importedBy}</div>
                    {selected !== entry.id && <InstallSummary libraryId={entry.id} />}
                  </div>
                  <Button tone={selected === entry.id ? "primary" : "quiet"} aria-pressed={selected === entry.id} aria-label={`Open ${entry.name} ${entry.version}`} onClick={() => { setSelected(entry.id); setMessage(null); }}>Open</Button>
                </li>
              ))}
            </ul>
          )}
        </Section>
        {selected && (
          <EntryDetail
            key={selected}
            libraryId={selected}
            onDeleted={() => {
              useLibraryInstallStore.getState().reset(selected);
              setSelected(current => current === selected ? null : current);
              setMessage("The package was removed from the Library.");
              void refresh();
            }}
            onActivate={setActivating}
          />
        )}
      </div>
      {activating && (
        <ActivationDialog
          automationId={activating}
          onClose={() => setActivating(null)}
          onEnabled={() => { setActivating(null); setMessage("The installed project is enabled and running."); }}
        />
      )}
    </div>
  );
}
