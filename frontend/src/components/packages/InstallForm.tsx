// frontend/src/components/packages/InstallForm.tsx — install a Library entry as a new,
// disabled automation: review the trigger for this site and bind its device roles.
// Enabling is a separate step on the activation screen.
import { useEffect, useState } from "react";
import { AutomationAuthoringFields } from "../AutomationAuthoringFields";
import { isAutomationTriggerType, triggerCarriesPattern, triggerIsConfigured, type AutomationTriggerType } from "../automation-authoring";
import { checkLibraryInstallation, PackageRequestError, type LibraryEntryDetail } from "../../lib/package-api";
import { useAuthStore } from "../../store/auth-store";
import { useLibraryInstallStore } from "../../store/library-install-store";
import { Button, Notice } from "../endpoints/ui";
import { BINDINGS_SELECT_HARDWARE, BindingPicker } from "./BindingPicker";

function InstallationCheck({ libraryId, submission }: { libraryId: string; submission: string }) {
  const [checking, setChecking] = useState(false);
  const [message, setMessage] = useState("");
  const check = async () => {
    setChecking(true);
    setMessage("");
    try {
      const result = await checkLibraryInstallation(libraryId, submission);
      if (!result?.automationId || typeof result.name !== "string" || typeof result.enabled !== "boolean") {
        throw new Error("Invalid status");
      }
      setMessage(`Installed “${result.name}” (${result.automationId}). Currently ${result.enabled ? "enabled" : "disabled"}.`);
    } catch (error) {
      setMessage(error instanceof PackageRequestError && error.status === 410
        ? "The installed automation was deleted."
        : "No installation confirmed. The request may still be in progress. Check Automations before creating another copy.");
    } finally {
      setChecking(false);
    }
  };
  return (
    <>
      <Button disabled={checking} onClick={() => { void check(); }}>{checking ? "Checking…" : "Check installation"}</Button>
      {message && <p role="status" className="text-xs text-[#BFE8FF]">{message}</p>}
    </>
  );
}

export function InstallForm({ detail, onActivate }: {
  detail: LibraryEntryDetail;
  /** Open the activation screen for the installed automation. */
  onActivate: (automationId: string) => void;
}) {
  const attempt = useLibraryInstallStore(s => s.attempts.get(detail.entry.id));
  const installEntry = useLibraryInstallStore(s => s.install);
  const reset = useLibraryInstallStore(s => s.reset);
  const recover = useLibraryInstallStore(s => s.recover);
  const session = useAuthStore(s => s.session);
  useEffect(() => { void recover(detail.entry.id); }, [detail.entry.id, session, recover]);
  const suggested = attempt?.request?.trigger ?? detail.trigger;
  const [name, setName] = useState(attempt?.request?.name ?? detail.summary.name);
  const [triggerType, setTriggerType] = useState<AutomationTriggerType>(isAutomationTriggerType(suggested.type) ? suggested.type : "mqtt");
  const [topic, setTopic] = useState(suggested.topic ?? "");
  const [cronExpression, setCronExpression] = useState(suggested.cronExpression ?? "");
  const [triggerValid, setTriggerValid] = useState(true);
  const emptyBindings = () => Object.fromEntries(detail.roles.map(role => [role.name, ""]));
  const [bindings, setBindings] = useState<Record<string, string>>(() => ({ ...emptyBindings(), ...attempt?.request?.bindings }));
  const busy = attempt?.status === "pending";
  const error = attempt?.status === "refused" ? attempt.error : null;

  const unboundRequired = detail.roles.filter((role) => !role.optional && !bindings[role.name]).map((role) => role.name);
  const ready = name.trim().length > 0 && triggerIsConfigured(triggerType, topic, cronExpression, triggerValid);

  const install = () => {
    if (!ready) return;
    const chosen = Object.fromEntries(Object.entries(bindings).filter(([, deviceId]) => deviceId !== ""));
    void installEntry(detail, {
      name: name.trim(),
      trigger: {
        type: triggerType,
        ...(triggerCarriesPattern(triggerType) && topic.trim() ? { topic: topic.trim() } : {}),
        ...(triggerType === "cron" ? { cronExpression } : {}),
      },
      ...(Object.keys(chosen).length ? { bindings: chosen } : {}),
    });
  };

  if (!attempt) return <p role="status">Checking for an earlier installation…</p>;

  if (attempt.status === "unavailable") {
    return (
      <Notice tone="error">
        Browser storage is unavailable. Installation was not sent. Allow site storage and reopen the Library.
        <Button onClick={() => { reset(detail.entry.id); void recover(detail.entry.id); }}>Check browser storage</Button>
      </Notice>
    );
  }

  if (attempt.status === "unknown") {
    return (
      <div className="space-y-3">
        <Notice tone="error">
          {attempt.confirmedElsewhere
            ? "A copy was installed in another tab."
            : `Could not confirm installation${attempt.request ? ` of “${attempt.request.name}”` : " from this browser"}. A disabled automation may have been created.`}{" "}
          Check Automations before installing another copy.
        </Notice>
        <InstallationCheck key={attempt.submission} libraryId={detail.entry.id} submission={attempt.submission} />
        <Button onClick={() => reset(detail.entry.id)}>Prepare another installation</Button>
      </div>
    );
  }

  if (attempt.status === "installed") {
    const { result, request } = attempt;
    return (
      <div className="space-y-3">
        <Notice tone="ok">
          Installed “{request.name}” as a disabled automation. Nothing runs until it is enabled on the activation screen.
        </Notice>
        {!!detail.summary.events?.subscribes.length && (
          <Notice tone="info">
            Installed with unbound aliases: {detail.summary.events.subscribes.map(s => s.alias).join(", ")}.
            An admin can bind and approve each subscription in Events.
          </Notice>
        )}
        {result.notices.slice(1).map((notice) => <Notice key={notice} tone="info">{notice}</Notice>)}
        {!result.activation.ready && (
          <Notice tone="warn">
            Status at installation — Not ready to enable yet: {result.activation.problems.map((problem) => `${problem.role}: ${problem.message}`).join("; ")}. Review current bindings on the activation screen.
          </Notice>
        )}
        <div className="flex gap-2">
          <Button tone="primary" onClick={() => onActivate(result.automationId)}>Review and enable…</Button>
          <Button onClick={() => { reset(detail.entry.id); setBindings(emptyBindings()); }}>Install another copy</Button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <fieldset className="min-w-0" disabled={busy}>
        <AutomationAuthoringFields
          name={name}
          triggerType={triggerType}
          mqttTopic={topic}
          cronExpression={cronExpression}
          onNameChange={setName}
          onTriggerTypeChange={setTriggerType}
          onMqttTopicChange={setTopic}
          onCronExpressionChange={setCronExpression}
          onTriggerValidityChange={setTriggerValid}
        />
      </fieldset>
      <p className="text-[10px] leading-relaxed text-[#9AA6B2]">The trigger above starts as the package's suggestion. Check it suits this site: it is what the installed automation will use.</p>
      <div className="space-y-2">
        <h4 className="text-xs font-semibold text-[#E6EDF3]">Device bindings</h4>
        <p className="text-[10px] leading-relaxed text-[#9AA6B2]">{BINDINGS_SELECT_HARDWARE}</p>
        <BindingPicker
          roles={detail.roles.map((role) => ({ ...role, optional: role.optional === true }))}
          values={bindings}
          disabled={busy}
          onChange={(role, deviceId) => setBindings((current) => ({ ...current, [role]: deviceId }))}
        />
        {unboundRequired.length > 0 && (
          <Notice tone="warn">
            Required {unboundRequired.length === 1 ? "role" : "roles"} left unbound: {unboundRequired.join(", ")}. The project can be installed, but it cannot be enabled until {unboundRequired.length === 1 ? "it is" : "they are"} bound.
          </Notice>
        )}
      </div>
      {error && (
        <Notice tone="error">
          <p>{error.message}</p>
          {error.problems.length > 0 && (
            <ul className="mt-1 list-disc pl-4">
              {error.problems.map((problem, index) => {
                if (typeof problem?.message !== "string") return null;
                const where = "role" in problem ? problem.role : problem.at;
                return <li key={index}>{typeof where === "string" && where ? <span className="font-mono">{where}: </span> : null}{problem.message}</li>;
              })}
            </ul>
          )}
        </Notice>
      )}
      <Button tone="primary" onClick={install} disabled={busy || !ready}>{busy ? "Installing…" : "Install as disabled automation"}</Button>
    </div>
  );
}
