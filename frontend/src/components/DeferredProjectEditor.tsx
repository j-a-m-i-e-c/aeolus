import { Component, lazy, Suspense, type ComponentProps } from "react";
import type { AutomationProjectEditor } from "./AutomationProjectEditor";

const Editor = lazy(async () => {
  const { AutomationProjectEditor } = await import("./AutomationProjectEditor");
  return { default: AutomationProjectEditor };
});

type Props = ComponentProps<typeof AutomationProjectEditor>;

// Keep the host, including its draft, mounted if the editor chunk fails.
// Browsers can cache failed imports until reload, so let the user copy the
// current files before leaving. Never refresh or save a draft automatically.
export class DeferredProjectEditor extends Component<Props, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (this.state.failed) {
      return (
        <div className="h-full overflow-auto p-3 text-sm text-[#E6EDF3]">
          <p role="alert">The project editor is unavailable. Copy any unsaved work below before reloading the page.</p>
          {this.props.project.files.map((file) => (
            <details key={file.path} className="mt-3">
              <summary className="cursor-pointer break-all">{file.path}</summary>
              <textarea
                aria-label={file.path}
                readOnly
                value={file.content}
                className="mt-2 h-40 w-full rounded bg-background p-2 font-mono text-xs"
              />
            </details>
          ))}
        </div>
      );
    }
    return (
      <Suspense fallback={<div role="status" className="flex h-full items-center justify-center text-sm text-[#9AA6B2]">Loading project editor…</div>}>
        <Editor {...this.props} />
      </Suspense>
    );
  }
}
