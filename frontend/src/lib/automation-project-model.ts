export interface AutomationProjectFile {
  path: string;
  content: string;
}

export interface AutomationProjectSource {
  files: AutomationProjectFile[];
  logicEntry: string;
  uiEntry: string | null;
  legacyProjection?: boolean;
}

/**
 * Stable Monaco URI for one file in one Automation Project.
 *
 * Monaco keeps models alive while the project editor switches files. The
 * automation identity is therefore part of the URI so two projects that both
 * contain `logic/index.ts` can never share the same model.
 */
export function automationProjectModelUri(projectKey: string, filePath: string): string {
  // A project key must remain a single segment after Monaco decodes the URI.
  // Otherwise syncing "farm" can dispose models belonging to "farm/east".
  const namespace = encodeURIComponent(projectKey || "project");
  // Treat %, ? and # as file name characters while retaining import paths.
  const path = [namespace, ...filePath.split("/")].map(encodeURIComponent).join("/");
  return `file:///aeolus-project/${path}`;
}
