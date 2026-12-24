// frontend/src/components/packages/ExportPackageDialog.tsx — export an Automation
// Project as a package document, setting its package metadata first when it has none.
//
// Metadata is part of the project: saving it takes the project revision as If-Match and
// advances it. Export asks for exactly the revision this dialog holds, so a project that
// changed meanwhile is refused instead of exporting source nobody looked at.
import { useEffect, useId, useState } from "react";
import { usePendingAction } from "../../hooks/usePendingAction";
import { Plus, Trash2 } from "lucide-react";
import {
  downloadText,
  exportPackage,
  fetchPackageMetadata,
  PackageRequestError,
  savePackageMetadata,
  type PackageDeclarations,
  type PackageMetadataRecord,
  type PackageProblem,
} from "../../lib/package-api";
import { Button, Notice } from "../endpoints/ui";
import { EventDeclarations } from "./PackageReport";
import { Fact, INPUT_CLASS, PackageDialog } from "./PackageDialog";

export const EXPORT_CONTENTS_NOTE =
  "A package carries this project's source, its trigger as a suggestion, and the device roles and connectors it declares. It carries no device bindings, automation state, stored data, keys or API publication.";

interface RoleDraft { name: string; description: string; deviceType: string; capabilities: string; optional: boolean }
interface MetadataDraft { id: string; name: string; version: string; description: string; license: string; connectors: string; roles: RoleDraft[] }

const list = (value: string) => value.split(",").map((item) => item.trim()).filter(Boolean);

function draftOf(metadata: PackageMetadataRecord | null, fallbackName: string): MetadataDraft {
  if (!metadata) return { id: "", name: fallbackName.trim().slice(0, 100), version: "1.0.0", description: "", license: "", connectors: "", roles: [] };
  return {
    id: metadata.package.id,
    name: metadata.package.name,
    version: metadata.package.version,
    description: metadata.package.description ?? "",
    license: metadata.package.license ?? "",
    connectors: metadata.requirements.connectors.join(", "),
    roles: metadata.requirements.roles.map((role) => ({
      name: role.name, description: role.description ?? "", deviceType: role.deviceType ?? "",
      capabilities: role.capabilities.join(", "), optional: role.optional === true,
    })),
  };
}

function declarationsOf(draft: MetadataDraft): PackageDeclarations {
  return {
    package: {
      id: draft.id.trim(),
      name: draft.name.trim(),
      version: draft.version.trim(),
      ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
      ...(draft.license.trim() ? { license: draft.license.trim() } : {}),
    },
    requirements: {
      roles: draft.roles.map((role) => ({
        name: role.name.trim(),
        ...(role.description.trim() ? { description: role.description.trim() } : {}),
        ...(role.deviceType.trim() ? { deviceType: role.deviceType.trim() } : {}),
        capabilities: list(role.capabilities),
        ...(role.optional ? { optional: true } : {}),
      })),
      connectors: list(draft.connectors),
    },
  };
}

function Field({ label, value, onChange, placeholder, hint }: { label: string; value: string; onChange: (value: string) => void; placeholder?: string; hint?: string }) {
  const id = useId();
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-[10px] font-medium uppercase tracking-wider text-[#6B7785]">{label}</label>
      <input id={id} type="text" value={value} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} className={INPUT_CLASS} />
      {hint && <p className="text-[10px] text-[#6B7785]">{hint}</p>}
    </div>
  );
}

function MetadataForm({ draft, onChange }: { draft: MetadataDraft; onChange: (draft: MetadataDraft) => void }) {
  const set = (patch: Partial<MetadataDraft>) => onChange({ ...draft, ...patch });
  const setRole = (index: number, patch: Partial<RoleDraft>) => set({ roles: draft.roles.map((role, at) => (at === index ? { ...role, ...patch } : role)) });
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Package id" value={draft.id} onChange={(id) => set({ id })} placeholder="com.example.water" hint="Lowercase letters and digits, separated by dots or hyphens." />
        <Field label="Package name" value={draft.name} onChange={(name) => set({ name })} />
        <Field label="Version" value={draft.version} onChange={(version) => set({ version })} placeholder="1.0.0" hint="MAJOR.MINOR.PATCH. Give changed content a new version." />
        <Field label="License" value={draft.license} onChange={(license) => set({ license })} placeholder="Optional" />
      </div>
      <Field label="Description" value={draft.description} onChange={(description) => set({ description })} placeholder="Optional" />
      <Field label="Connectors" value={draft.connectors} onChange={(connectors) => set({ connectors })} placeholder="Optional, comma separated: aeolus-remote" />
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-[10px] font-medium uppercase tracking-wider text-[#6B7785]">Device roles</h3>
          <Button onClick={() => set({ roles: [...draft.roles, { name: "", description: "", deviceType: "", capabilities: "", optional: false }] })}><Plus size={11} />Add role</Button>
        </div>
        <p className="text-[10px] leading-relaxed text-[#9AA6B2]">A role names hardware the Logic asks for with roles.device(name). The installer binds each role to a local device.</p>
        {draft.roles.length === 0 && <p className="text-[11px] text-[#6B7785]">No roles declared.</p>}
        {draft.roles.map((role, index) => (
          <fieldset key={index} className="space-y-2 rounded-lg border border-[#202A36] p-3">
            <legend className="px-1 text-[10px] text-[#9AA6B2]">Role {index + 1}</legend>
            <div className="grid gap-2 sm:grid-cols-3">
              <Field label="Role name" value={role.name} onChange={(name) => setRole(index, { name })} placeholder="pump" />
              <Field label="Device type" value={role.deviceType} onChange={(deviceType) => setRole(index, { deviceType })} placeholder="Any" />
              <Field label="Capabilities" value={role.capabilities} onChange={(capabilities) => setRole(index, { capabilities })} placeholder="on/off" />
            </div>
            <Field label="Role description" value={role.description} onChange={(description) => setRole(index, { description })} placeholder="Optional" />
            <div className="flex items-center justify-between">
              <label className="flex items-center gap-2 text-[11px] text-[#E6EDF3]">
                <input type="checkbox" checked={role.optional} onChange={(event) => setRole(index, { optional: event.target.checked })} />
                Optional role
              </label>
              <Button tone="danger" onClick={() => set({ roles: draft.roles.filter((_, at) => at !== index) })} aria-label={`Remove role ${index + 1}`}><Trash2 size={11} />Remove</Button>
            </div>
          </fieldset>
        ))}
      </div>
    </div>
  );
}

type Outcome = { tone: "ok" | "warn" | "error"; message: string; problems?: PackageProblem[] } | null;

function outcomeOf(error: unknown, fallback: string): Outcome {
  if (error instanceof PackageRequestError) {
    if (error.reason === "revision-changed") {
      return { tone: "warn", message: "This automation changed on the server after this dialog opened. Close it and open Export again to work from the latest version." };
    }
    return { tone: "error", message: error.message, problems: error.problems as PackageProblem[] };
  }
  return { tone: "error", message: error instanceof Error ? error.message : fallback };
}

export function ExportPackageDialog({ automationId, automationName, revision: initialRevision, onClose, onChanged }: {
  automationId: string;
  automationName: string;
  revision: number;
  onClose: () => void;
  /** The project revision advanced (metadata was saved). */
  onChanged?: () => void;
}) {
  const [metadata, setMetadata] = useState<PackageMetadataRecord | null | undefined>(undefined);
  const [revision, setRevision] = useState(initialRevision);
  const [draft, setDraft] = useState<MetadataDraft | null>(null);
  const { pending: busy, run } = usePendingAction();
  const [outcome, setOutcome] = useState<Outcome>(null);

  useEffect(() => {
    let live = true;
    fetchPackageMetadata(automationId)
      .then((loaded) => {
        if (!live) return;
        setMetadata(loaded);
        if (!loaded) setDraft(draftOf(null, automationName));
      })
      .catch((error) => { if (live) { setMetadata(null); setOutcome(outcomeOf(error, "The package metadata could not be loaded")); } });
    return () => { live = false; };
  }, [automationId, automationName]);

  const save = () => {
    if (!draft) return;
    run(async () => {
      setOutcome(null);
      const saved = await savePackageMetadata(automationId, revision, declarationsOf(draft));
      setRevision(saved.revision);
      setMetadata(saved);
      setDraft(null);
      setOutcome({ tone: "ok", message: `Package metadata saved (revision ${saved.revision}).` });
      onChanged?.();
    }, (error) => {
      setOutcome(outcomeOf(error, "The package metadata could not be saved"));
    });
  };

  const download = () => {
    run(async () => {
      setOutcome(null);
      const exported = await exportPackage(automationId, revision);
      downloadText(exported.text, exported.filename);
      setOutcome({ tone: "ok", message: `Exported ${exported.filename} from revision ${exported.revision}.` });
    }, (error) => {
      setOutcome(outcomeOf(error, "The package could not be exported"));
    });
  };

  const editing = draft !== null;
  return (
    <PackageDialog
      title="Export package"
      subtitle={automationName}
      busy={busy}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>Close</Button>
          {editing
            ? <>
                {metadata && <Button onClick={() => setDraft(null)} disabled={busy}>Cancel edit</Button>}
                <Button tone="primary" onClick={save} disabled={busy || !draft.id.trim() || !draft.name.trim() || !draft.version.trim()}>Save metadata</Button>
              </>
            : metadata && <Button tone="primary" onClick={download} disabled={busy}>Download package</Button>}
        </>
      }
    >
      <div className="space-y-4 px-5 py-4">
        <p className="text-[10px] leading-relaxed text-[#9AA6B2]">{EXPORT_CONTENTS_NOTE}</p>
        {metadata === undefined && <p className="text-[11px] text-[#6B7785]">Loading package metadata…</p>}
        {editing && (
          <>
            {!metadata && <Notice tone="info">Set the package identity before exporting. Saving it changes the project revision.</Notice>}
            <fieldset disabled={busy} className="min-w-0">
              <MetadataForm draft={draft} onChange={setDraft} />
            </fieldset>
          </>
        )}
        {!editing && metadata && (
          <div className="space-y-3">
            <dl className="space-y-1">
              <EventDeclarations events={metadata.events} />
              <Fact label="Package id"><span className="font-mono">{metadata.package.id}</span></Fact>
              <Fact label="Name">{metadata.package.name}</Fact>
              <Fact label="Version">{metadata.package.version}</Fact>
              <Fact label="Roles">{metadata.requirements.roles.length ? metadata.requirements.roles.map((role) => `${role.name}${role.optional ? " (optional)" : ""}`).join(", ") : "None"}</Fact>
              <Fact label="Connectors">{metadata.requirements.connectors.length ? metadata.requirements.connectors.join(", ") : "None"}</Fact>
              <Fact label="Revision">{revision}</Fact>
            </dl>
            <Button onClick={() => setDraft(draftOf(metadata, automationName))} disabled={busy}>Edit metadata</Button>
          </div>
        )}
        {outcome && (
          <Notice tone={outcome.tone}>
            <p>{outcome.message}</p>
            {outcome.problems && outcome.problems.length > 0 && (
              <ul className="mt-1 list-disc pl-4">{outcome.problems.map((problem, index) => <li key={index}>{problem.at ? <span className="font-mono">{problem.at}: </span> : null}{problem.message}</li>)}</ul>
            )}
          </Notice>
        )}
      </div>
    </PackageDialog>
  );
}
