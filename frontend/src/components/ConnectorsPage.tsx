// frontend/src/components/ConnectorsPage.tsx — Connector management dashboard

import { lazy, Suspense } from "react";
import { RemoteDestination } from "./RemoteSetup";
import { ConnectorFields } from "./connectors/ConnectorFields";
import { SetupWizard } from "./connectors/SetupWizard";
import { useConnectorManagement } from "./connectors/useConnectorManagement";
import { m as motion, AnimatePresence } from "framer-motion";
import { DynamicIcon } from "./DynamicIcon";
import { Code2, LockKeyhole, RefreshCw, Power, PowerOff, RotateCcw, ChevronRight, Loader2 } from "lucide-react";
import { useReadOnlyDemo } from "../hooks/useReadOnlyDemo";
import { useAuthStore } from "../store/auth-store";

const HueBridgeLights = lazy(() => import("./panes/hue/HueBridgeLights").catch(() => ({
  default: () => <p role="alert">Hue light management is unavailable. Reload the page to try again.</p>,
})));

function HealthDot({ status }: { status: "connected" | "degraded" | "disconnected" }) {
  const color =
    status === "connected" ? "bg-[#22C55E]" :
    status === "degraded" ? "bg-[#F59E0B]" :
    "bg-[#EF4444]";
  return <div className={`w-2.5 h-2.5 rounded-full ${color}`} title={status} />;
}

export function ConnectorsPage() {
  const readOnly = useReadOnlyDemo();
  // A change of access drops drafts and aborts the old wizard via its
  // unmount cleanup. It is not an operator request to disable the instance.
  return <ConnectorManagement key={readOnly ? "preview" : "admin"} readOnly={readOnly} />;
}

function ConnectorManagement({ readOnly }: { readOnly: boolean }) {
  const isAdmin = useAuthStore(s => s.user?.role === "admin");
  const { available, enabled, loading, refresh, refreshFailed, wizard, enable, instances } = useConnectorManagement(readOnly);
  const { session: setup, type: setupType, error: setupError } = wizard;
  const { draft, awaitingList, demoPairedType } = enable;
  const { visible, edit, actionErrors, pending, incomplete } = instances;
  const enabledTypes = new Set(enabled.map((e) => e.connectorType));

  const disableButton = (id: string) => (
    <button
      onClick={() => instances.run(id, "disable")}
      disabled={pending.has(id)}
      className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-[#EF4444]/10 text-[#EF4444] border border-[#EF4444]/20 hover:bg-[#EF4444]/20 transition-colors disabled:opacity-50"
    >
      <PowerOff size={12} />
      Disable
    </button>
  );

  if (loading) {
    return <div className="text-center py-12 text-[#6B7785]">Loading connectors...</div>;
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-[#E6EDF3]">Connectors</h1>
        <button onClick={refresh} className="text-[#6B7785] hover:text-primary transition-colors" title="Refresh">
          <RefreshCw size={16} />
        </button>
      </div>

      {readOnly && (
        <div className="flex items-start gap-3 rounded-xl border border-[#31506A] bg-[#0D1822] px-4 py-3">
          <LockKeyhole size={17} className="mt-0.5 shrink-0 text-[#72B7E6]" />
          <div>
            <div className="text-xs font-semibold uppercase tracking-[0.12em] text-[#8CC9F0]">
              Public demo · read only
            </div>
            <p className="mt-1 text-xs leading-relaxed text-[#8B9AAA]">
              Connectors teach Aeolus how to talk to commercial hardware and local ecosystems. Open any
              connector below to explore its real configuration or setup flow. You can interact with the
              controls here, but the public demo never saves credentials or changes connector state.
            </p>
          </div>
        </div>
      )}

      {refreshFailed && ![...pending.values()].some(action => action === "refresh" || action === "refreshAfterRetry") && (
        <p role="alert" className="text-xs text-amber-200">Could not refresh connectors. Use Refresh to check the current list.</p>
      )}
      {setupError && <p role="alert" className="text-xs text-amber-200">{setupError.message}</p>}

      {/* Setup wizard overlay */}
      <AnimatePresence>
        {setup && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            className="bg-surface border border-primary/30 rounded-xl p-5"
          >
            <SetupWizard key={setup.version} session={setup} onFinish={wizard.finish} />
          </motion.div>
        )}
      </AnimatePresence>

      {/* Enabled connectors — hide connectors mid-setup or with incomplete setup */}
      {visible.length > 0 && (
        <div className="space-y-3">
          <h2 className="text-xs font-semibold text-[#9AA6B2] uppercase tracking-wider">Active Connectors</h2>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {visible.map((conn) => (
              <div key={conn.id} className="bg-surface border border-[#2A3441] rounded-xl p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <div className="p-2 rounded-lg bg-primary/10">
                      <DynamicIcon name={conn.icon} size={18} className="text-primary" />
                    </div>
                    <div>
                      <div className="text-sm font-medium text-[#E6EDF3]">{conn.displayName}</div>
                      <div className="text-[10px] text-[#6B7785] font-mono">{conn.connectorType}</div>
                    </div>
                  </div>
                  <HealthDot status={conn.health.status} />
                </div>

                <div className="flex items-center gap-4 text-xs text-[#9AA6B2]">
                  <span>{conn.deviceCount} device{conn.deviceCount !== 1 ? "s" : ""}</span>
                  <span className="capitalize">{conn.health.status}</span>
                  {conn.health.lastSeen > 0 && (
                    <span>Last seen {new Date(conn.health.lastSeen).toLocaleTimeString()}</span>
                  )}
                </div>

                {!readOnly && conn.connectorType === "aeolus-remote" && (
                  <div className="space-y-1">
                    <RemoteDestination config={conn.config} />
                    <p className="break-all font-mono text-[11px] text-[#9AA6B2]">aeolus-remote-{conn.id}</p>
                  </div>
                )}

                {conn.health.errorMessage && (
                  <p className="text-[10px] text-[#EF4444] bg-[#EF4444]/10 px-2 py-1 rounded">{conn.health.errorMessage}</p>
                )}

                {conn.health.warnings?.map((warning) => (
                  <p key={warning} role="status" className="text-[10px] text-amber-200 bg-amber-500/10 border border-amber-500/30 px-2 py-1 rounded">{warning}</p>
                ))}

                {actionErrors.has(conn.id) && (
                  <p role="alert" className="text-xs text-[#EF4444]">{actionErrors.get(conn.id)} {conn.displayName}.</p>
                )}
                {(pending.get(conn.id) === "refresh" || pending.get(conn.id) === "refreshAfterRetry") && (
                  <div role={refreshFailed ? "alert" : "status"} className="text-xs text-amber-200">
                    {pending.get(conn.id) === "refresh" ? "Configuration saved. " : "Retry requested. "}
                    {refreshFailed ? "Could not reload settings." : "Waiting for current settings."}
                    <button type="button" className="ml-2 underline" onClick={refresh}>
                      Refresh settings
                    </button>
                  </div>
                )}

                {edit?.id === conn.id && pending.get(conn.id) !== "refresh" && (() => {
                  const schema = available.find((a) => a.metadata.id === conn.connectorType)?.configSchema ?? [];
                  return (
                    <div className="space-y-3 pt-2 border-t border-[#2A3441]">
                      <ConnectorFields schema={schema} values={edit.values}
                        onChange={instances.change}
                        type={conn.connectorType} enabled={enabled} editing={conn}>
                        {blocked => <>
                          {edit.error && <p role="alert" className="text-[10px] text-[#EF4444] bg-[#EF4444]/10 px-2 py-1 rounded">{edit.error}</p>}
                          <div className="flex gap-2">
                            <button
                              onClick={() => instances.run(conn.id, "save")}
                              disabled={blocked || pending.has(conn.id)}
                              className="px-3 py-1.5 text-xs font-medium rounded-lg bg-primary/20 text-primary border border-primary/30 hover:bg-primary/30 transition-colors disabled:opacity-50"
                            >
                              Save configuration
                            </button>
                            <button
                              onClick={instances.cancelEdit}
                              className="px-3 py-1.5 text-xs font-medium rounded-lg bg-elevated text-[#9AA6B2] border border-[#2A3441]"
                            >
                              Cancel
                            </button>
                          </div>
                        </>}
                      </ConnectorFields>
                    </div>
                  );
                })()}

                {!readOnly && (
                  <div className="flex gap-2">
                    {edit?.id !== conn.id && (
                      <button
                        onClick={() => instances.beginEdit(conn)}
                        disabled={pending.get(conn.id) === "refresh" || pending.get(conn.id) === "disable"}
                        className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-elevated text-[#9AA6B2] border border-[#2A3441] hover:text-[#E6EDF3] transition-colors"
                      >
                        Edit configuration
                      </button>
                    )}
                    {conn.health.status === "disconnected" && (
                      <button
                        onClick={() => instances.run(conn.id, "retry")}
                        disabled={pending.has(conn.id)}
                        className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-[#F59E0B]/20 text-[#F59E0B] border border-[#F59E0B]/30 hover:bg-[#F59E0B]/30 transition-colors disabled:opacity-50"
                      >
                        <RotateCcw size={12} />
                        Retry
                      </button>
                    )}
                    {disableButton(conn.id)}
                  </div>
                )}

                {isAdmin && !readOnly && conn.connectorType === "hue" && conn.health.status !== "disconnected"
                  && !pending.has(conn.id) && (
                  <Suspense fallback={<p role="status" className="text-xs">Loading Hue lights…</p>}>
                    <HueBridgeLights connectorId={conn.id} health={conn.health}
                      includeLegacy={enabled.filter(item => item.connectorType === "hue").length === 1} />
                  </Suspense>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Available connector types */}
      <div className="space-y-3">
        <h2 className="text-xs font-semibold text-[#9AA6B2] uppercase tracking-wider">Available Connectors</h2>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {available.map((connType) => {
            // A multi-instance type stays enableable; the others show "Active" once enabled.
            const isEnabled = enabledTypes.has(connType.metadata.id) && !connType.metadata.multiInstance;
            const activeCount = enabled.filter((e) => e.connectorType === connType.metadata.id).length;
            const form = draft?.type === connType.metadata.id ? draft : null;
            const waiting = awaitingList.has(connType.metadata.id);
            const submitting = awaitingList.get(connType.metadata.id) === Infinity;

            // Check if this is a requiresSetup connector with incomplete setup (ghost record)
            const enabledInstance = enabled.find((e) => e.connectorType === connType.metadata.id);
            const isIncompleteSetup = isEnabled && connType.metadata.requiresSetup
              && enabledInstance && incomplete(enabledInstance);

            return (
              <div key={connType.metadata.id} className="bg-surface border border-[#2A3441] rounded-xl p-5 space-y-4">
                <div className="flex items-start justify-between gap-4">
                  <div className="flex items-start gap-3">
                    <div className="p-2.5 rounded-lg bg-elevated shrink-0">
                      <DynamicIcon name={connType.metadata.icon} size={20} className="text-[#9AA6B2]" />
                    </div>
                    <div className="space-y-1">
                      <div className="text-sm font-semibold text-[#E6EDF3]">{connType.metadata.displayName}</div>
                      <div className="text-xs text-[#6B7785] leading-relaxed">{connType.metadata.description}</div>
                    </div>
                  </div>
                  <div className="shrink-0">
                  {readOnly ? (
                    <button
                      onClick={() => form ? enable.close() : enable.open(connType)}
                      className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-primary/10 text-primary border border-primary/25 hover:bg-primary/20 transition-colors"
                    >
                      <ChevronRight size={12} />
                      {form ? "Close" : connType.metadata.requiresSetup ? "Explore setup" : "Explore config"}
                    </button>
                  ) : setupType === connType.metadata.id ? (
                    <span className="text-xs text-[#9AA6B2]">Setup in progress</span>
                  ) : waiting && !form ? (
                    <span className="text-xs text-[#9AA6B2]">Refresh to check</span>
                  ) : isIncompleteSetup ? (
                    <button
                      onClick={() => wizard.start(connType.metadata.id, enabledInstance.id)}
                      disabled={pending.has(enabledInstance.id)}
                      className="flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-lg bg-[#F59E0B]/20 text-[#F59E0B] border border-[#F59E0B]/30 hover:bg-[#F59E0B]/30 transition-colors disabled:opacity-50"
                    >
                      Setup
                    </button>
                  ) : isEnabled && !form ? (
                    <span className="text-[10px] px-2 py-0.5 rounded bg-[#22C55E]/20 text-[#22C55E]">Active</span>
                  ) : (
                    <button
                      onClick={() => form ? enable.close() : enable.open(connType)}
                      className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-primary/20 text-primary border border-primary/30 hover:bg-primary/30 transition-colors"
                    >
                      <Power size={12} />
                      {form ? "Cancel" : "Enable"}
                    </button>
                  )}
                  </div>
                </div>

                <div className="flex flex-wrap gap-2">
                  {connType.metadata.multiInstance && activeCount > 0 && (
                    <span className="text-[10px] px-2 py-1 rounded-md bg-[#22C55E]/15 text-[#22C55E]">{activeCount} active</span>
                  )}
                  {connType.metadata.supportedDeviceTypes.map((dt) => (
                    <span key={dt} className="text-[10px] px-2 py-1 rounded-md bg-elevated text-[#6B7785] capitalize">{dt}</span>
                  ))}
                </div>

                {/* An incomplete instance can still need a manual Disable after cleanup failed. */}
                {isIncompleteSetup && !readOnly && !waiting && setupType !== connType.metadata.id && enabledInstance.health.errorMessage && (
                  <div className="flex items-center gap-2">
                    <p className="text-xs text-amber-200">{enabledInstance.health.errorMessage}</p>
                    {disableButton(enabledInstance.id)}
                    {actionErrors.has(enabledInstance.id) && <p role="alert" className="text-xs text-[#EF4444]">Could not disable.</p>}
                  </div>
                )}

                {/* Config form when enabling */}
                {form && (
                  <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: "auto" }}
                    className="pt-2 border-t border-[#2A3441]"
                  >
                    <fieldset disabled={submitting} className="space-y-3">
                      <ConnectorFields schema={connType.configSchema} values={form.values}
                        onChange={enable.change}
                        type={connType.metadata.id} enabled={readOnly ? [] : enabled}>
                        {blocked => <>
                          {form.error && <p role="alert" className="text-[10px] text-[#EF4444] bg-[#EF4444]/10 px-2 py-1 rounded">{form.error}</p>}

                          {readOnly && connType.metadata.requiresSetup && (
                            <div className="rounded-lg border border-[#31506A] bg-[#0D1822] p-3 space-y-3">
                              <div className="space-y-1">
                                <div className="text-[10px] font-semibold uppercase tracking-wider text-[#8CC9F0]">Setup preview</div>
                                <p className="text-xs leading-relaxed text-[#8B9AAA]">
                                  Aeolus discovers the bridge on the local network, waits for its physical link button,
                                  stores the resulting local API credential, then discovers devices. The demo can mimic
                                  that physical button press without creating a connector.
                                </p>
                              </div>
                              {demoPairedType === connType.metadata.id ? (
                                <div className="rounded-lg border border-[#22C55E]/25 bg-[#22C55E]/8 px-3 py-2 text-xs text-[#8ED9A5]">
                                  Bridge authorised · next Aeolus would discover its devices. Nothing was saved.
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => enable.simulatePairing(connType.metadata.id)}
                                  className="w-full py-2 text-xs font-medium rounded-lg bg-[#F59E0B]/15 text-[#E7BB70] border border-[#F59E0B]/25 hover:bg-[#F59E0B]/20 transition-colors"
                                >
                                  Simulate physical bridge button
                                </button>
                              )}
                            </div>
                          )}

                          <button
                            onClick={readOnly ? undefined : enable.submit}
                            disabled={blocked || readOnly || waiting || isEnabled}
                            className="w-full py-2 text-xs font-medium rounded-lg bg-primary/20 text-primary border border-primary/30 hover:bg-primary/30 transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                          >
                            {submitting ? (
                              <Loader2 size={14} className="animate-spin mx-auto" />
                            ) : readOnly ? (
                              "Demo preview · not saved"
                            ) : (
                              "Enable Connector"
                            )}
                          </button>
                        </>}
                      </ConnectorFields>
                    </fieldset>
                  </motion.div>
                )}
              </div>
            );
          })}

          <div className="bg-surface border border-dashed border-primary/30 rounded-xl p-5 space-y-4">
            <div className="flex items-start gap-3">
              <div className="p-2.5 rounded-lg bg-primary/10 shrink-0">
                <Code2 size={20} className="text-primary" />
              </div>
              <div className="space-y-1">
                <div className="text-sm font-semibold text-[#E6EDF3]">Your hardware here</div>
                <p className="text-xs text-[#6B7785] leading-relaxed">
                  Aeolus is open source. If the bridge, protocol or weird bit of kit you use is missing,
                  connectors are designed to be extended without changing the automation model.
                </p>
              </div>
            </div>
            <a
              href="https://github.com/j-a-m-i-e-c/aeolus/blob/main/src/connectors/README.md"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:text-[#7FD9F2] transition-colors"
            >
              Write a connector <ChevronRight size={12} />
            </a>
          </div>
        </div>

        {available.length === 0 && !refreshFailed && (
          <div className="text-center py-8 text-[#6B7785]">
            <p className="text-sm">No connector types discovered</p>
            <p className="text-[10px] mt-1">Add connector modules to src/connectors/ and restart</p>
          </div>
        )}
      </div>
    </div>
  );
}
