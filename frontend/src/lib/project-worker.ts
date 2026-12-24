import { create } from "zustand";

// Monaco shares one worker per language across editor panes. Keep the failure
// visible until a replacement actually replies, even if a pane was reopened.
type Language = "typescript" | "javascript";
const failures = create<Record<Language, boolean>>(() => ({ typescript: false, javascript: false }));
const watches = new Map<Language, AbortController>();

export function useProjectWorkerFailed(language: string) {
  return failures(state => language === "typescript" || language === "javascript" ? state[language] : false);
}

export function startProjectWorker(language: Language, createWorker: () => Worker): Worker {
  // Stop observing the previous worker without touching Monaco's own handlers.
  watches.get(language)?.abort();
  const watch = new AbortController();
  watches.set(language, watch);
  const failed = () => {
    watch.abort();
    failures.setState({ [language]: true });
  };

  try {
    const worker = createWorker();
    const options = { once: true, signal: watch.signal };
    worker.addEventListener("error", failed, options);
    worker.addEventListener("messageerror", failed, options);
    worker.addEventListener("message", () => failures.setState({ [language]: false }), options);
    return worker;
  } catch (error) {
    failed();
    throw error;
  }
}
