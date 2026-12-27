import { ChevronRight, Loader2, X } from "lucide-react";
import { useConnectorSetup } from "../useConnectorSetup";
import { ConfigForm } from "./ConnectorFields";
import type { SetupSession } from "./useConnectorManagement";

export function SetupWizard({ session, onFinish }: {
  session: SetupSession;
  onFinish: (discard: boolean, confirmed?: boolean) => void;
}) {
  const { steps, connectorId, controller } = session;
  const {
    currentStepIdx, stepParams, setStepParams, accumulatedConfig, phase, message, close,
    isButtonPressStep, polling, pollSeconds, executeStep,
  } = useConnectorSetup(
    connectorId, steps, controller.signal, session.onSaved, session.onSaveFailed, session.confirmConnection, onFinish,
  );
  const currentStep = steps[currentStepIdx];
  if (!currentStep) return null;

  const loading = phase === "checking" || phase === "saving" || phase === "connecting";
  const saved = phase === "connecting" || phase === "connectionFailed";
  const showStep = phase === "ready" || phase === "checking" || phase === "expired";
  const failed = phase === "saveFailed" || phase === "connectionFailed" ||
    phase === "expired" || /fail|error/i.test(message);
  const action = phase === "saveFailed" ? "Retry save"
    : phase === "connectionFailed" ? "Retry connection"
    : phase === "expired" ? "Retry" : "Continue";

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-[#E6EDF3]">Setup Required</h2>
        <button aria-label="Close setup" onClick={close} className="text-[#6B7785] hover:text-[#9AA6B2]">
          <X size={16} />
        </button>
      </div>
      <div className="flex items-center gap-2 text-xs text-[#6B7785]">
        {steps.map((step, i) => (
          <div key={step.id} className="flex items-center gap-1">
            <span className={`px-2 py-0.5 rounded ${i === currentStepIdx ? "bg-primary/20 text-primary" : i < currentStepIdx ? "bg-[#22C55E]/20 text-[#22C55E]" : "bg-elevated text-[#6B7785]"}`}>
              {i + 1}
            </span>
            <span className={i === currentStepIdx ? "text-[#E6EDF3]" : ""}>{step.title}</span>
            {i < steps.length - 1 && <ChevronRight size={12} />}
          </div>
        ))}
      </div>

      {showStep && <div className="text-sm text-[#9AA6B2] space-y-2">
        {currentStep.description.split("\n\n").map((block, i) => {
          const trimmed = block.trim();
          if (trimmed.startsWith("**") && trimmed.endsWith("**")) {
            // Bold heading (e.g. **Prerequisites:**)
            return <h4 key={i} className="text-xs font-semibold text-[#E6EDF3] mt-3 first:mt-0">{trimmed.replace(/\*\*/g, "")}</h4>;
          }
          if (trimmed.includes("\n•") || trimmed.startsWith("•")) {
            // Bullet list
            const lines = trimmed.split("\n").filter(l => l.trim());
            // Check if first line is a heading
            const firstLine = lines[0].trim();
            const isHeading = firstLine.startsWith("**");
            return (
              <div key={i}>
                {isHeading && <h4 className="text-xs font-semibold text-[#E6EDF3] mt-3">{firstLine.replace(/\*\*/g, "")}</h4>}
                <ul className="space-y-1 mt-1">
                  {lines.filter(l => l.trim().startsWith("•")).map((line, j) => (
                    <li key={j} className="flex items-start gap-2 text-xs text-[#9AA6B2]">
                      <span className="text-[#6B7785] mt-0.5">•</span>
                      <span>{line.trim().replace(/^•\s*/, "")}</span>
                    </li>
                  ))}
                </ul>
              </div>
            );
          }
          return <p key={i} className="text-xs">{trimmed}</p>;
        })}
      </div>}

      {/* Visual pairing guide for physical button-press steps */}
      {showStep && isButtonPressStep && (
        <div className="flex items-center gap-4 p-4 rounded-xl bg-elevated border border-[#2A3441]">
          <div className="flex-shrink-0">
            <svg width="80" height="64" viewBox="0 0 80 64" fill="none" xmlns="http://www.w3.org/2000/svg">
              <rect x="8" y="20" width="64" height="36" rx="8" fill="#1A2330" stroke="#2A3441" strokeWidth="1.5" />
              <circle cx="20" cy="48" r="2" fill="#3BA4FF" opacity="0.6" />
              <circle cx="28" cy="48" r="2" fill="#3BA4FF" opacity="0.6" />
              <circle cx="36" cy="48" r="2" fill="#3BA4FF" opacity="0.6" />
              <circle cx="40" cy="20" r="12" fill="#121821" stroke="#3BA4FF" strokeWidth="2">
                <animate attributeName="stroke-opacity" values="1;0.3;1" dur="2s" repeatCount="indefinite" />
              </circle>
              <circle cx="40" cy="20" r="6" fill="#3BA4FF" opacity="0.3">
                <animate attributeName="opacity" values="0.3;0.7;0.3" dur="2s" repeatCount="indefinite" />
              </circle>
              <path d="M62 8 L48 16" stroke="#5CE1E6" strokeWidth="1.5" strokeLinecap="round" markerEnd="url(#arrowhead)" />
              <defs>
                <marker id="arrowhead" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
                  <path d="M0,0 L6,3 L0,6" fill="none" stroke="#5CE1E6" strokeWidth="1" />
                </marker>
              </defs>
              <text x="64" y="8" fill="#5CE1E6" fontSize="8" fontFamily="Inter, sans-serif" fontWeight="600">Press</text>
            </svg>
          </div>
          <div className="space-y-1.5">
            {polling ? (
              <>
                <div className="flex items-center gap-2">
                  <Loader2 size={14} className="animate-spin text-primary" />
                  <span className="text-xs font-medium text-[#E6EDF3]">Waiting for button press...</span>
                </div>
                <div className="w-full bg-[#2A3441] rounded-full h-1.5">
                  <div
                    className="bg-primary h-1.5 rounded-full transition-all duration-1000"
                    style={{ width: `${Math.min((pollSeconds / 30) * 100, 100)}%` }}
                  />
                </div>
                <p className="text-[10px] text-[#6B7785]">{30 - pollSeconds}s remaining</p>
              </>
            ) : (
              <>
                <div className="flex items-center gap-2">
                  <div className="w-5 h-5 rounded-full bg-[#F59E0B]/20 flex items-center justify-center">
                    <span className="text-[10px] font-bold text-[#F59E0B]">!</span>
                  </div>
                  <span className="text-xs font-medium text-[#E6EDF3]">30-second pairing window</span>
                </div>
                <p className="text-[11px] text-[#6B7785] leading-relaxed">
                  Press the button on the bridge. Aeolus will detect it automatically.
                </p>
              </>
            )}
          </div>
        </div>
      )}

      {showStep && currentStep.fields && currentStep.fields.length > 0 && !isButtonPressStep && (
        <fieldset disabled={loading}>
          <ConfigForm schema={currentStep.fields} values={{ ...accumulatedConfig, ...stepParams }} onChange={setStepParams} />
        </fieldset>
      )}

      {message && (
        <p role={failed ? "alert" : "status"} className={`text-xs px-3 py-2 rounded-lg ${failed ? "bg-[#EF4444]/10 text-[#EF4444]" : "bg-primary/10 text-primary"}`}>
          {message}
        </p>
      )}

      <div className="flex gap-2">
        <button onClick={close} className="flex-1 py-2 text-xs font-medium rounded-lg bg-elevated text-[#6B7785] border border-[#2A3441] hover:text-[#9AA6B2] transition-colors">
          {saved ? "Close" : "Cancel"}
        </button>
        {!polling && (
          <button
            onClick={executeStep}
            disabled={loading}
            className="flex-1 py-2 text-xs font-medium rounded-lg bg-primary/20 text-primary border border-primary/30 hover:bg-primary/30 transition-colors disabled:opacity-50"
          >
            {loading ? <Loader2 size={14} className="animate-spin mx-auto" /> : action}
          </button>
        )}
      </div>
    </div>
  );
}
