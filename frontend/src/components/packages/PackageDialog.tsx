// frontend/src/components/packages/PackageDialog.tsx — the modal frame shared by the
// export and activation screens. Escape closes it unless work is in progress.
import { useEffect, useId, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { Overlay } from "../endpoints/ui";

export function PackageDialog({ title, subtitle, busy = false, wide = false, onClose, children, footer }: {
  title: string;
  subtitle?: ReactNode;
  busy?: boolean;
  /** Room for side-by-side review, such as a source diff. */
  wide?: boolean;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const titleId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => { headingRef.current?.focus(); }, []);
  return (
    <Overlay>
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        onKeyDown={(event) => { if (event.key === "Escape" && !busy) onClose(); }}
      >
        <div role="dialog" aria-modal="true" aria-labelledby={titleId} className={`flex max-h-[90vh] w-full ${wide ? "max-w-5xl" : "max-w-2xl"} flex-col rounded-xl border border-[#2A3441] bg-[#10161F] shadow-xl`}>
          <div className="flex items-start gap-3 border-b border-[#202A36] px-5 py-4">
            <div className="min-w-0 flex-1">
              <h2 id={titleId} ref={headingRef} tabIndex={-1} className="text-sm font-semibold text-[#E6EDF3] focus:outline-none">{title}</h2>
              {subtitle && <div className="mt-0.5 text-[11px] text-[#9AA6B2]">{subtitle}</div>}
            </div>
            <button type="button" onClick={onClose} disabled={busy} aria-label="Close" title="Close" className="p-1 text-[#6B7785] transition-colors hover:text-[#E6EDF3] disabled:opacity-40">
              <X size={14} />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
          {footer && <div className="flex items-center justify-end gap-2 border-t border-[#202A36] px-5 py-3">{footer}</div>}
        </div>
      </div>
    </Overlay>
  );
}

/** A labelled value row for package facts. */
export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-3 text-[11px] leading-relaxed">
      <dt className="w-28 shrink-0 text-[#6B7785]">{label}</dt>
      <dd className="min-w-0 flex-1 break-words text-[#E6EDF3]">{children}</dd>
    </div>
  );
}

export const SELECT_CLASS = "w-full rounded-lg border border-[#2A3441] bg-[#0B0F14] px-3 py-2 text-xs text-[#E6EDF3] focus:border-primary focus:outline-none";
export const INPUT_CLASS = "w-full rounded-lg border border-[#2A3441] bg-[#0B0F14] px-3 py-2 text-xs text-[#E6EDF3] placeholder-[#6B7785] focus:border-primary focus:outline-none";
