// Translate compiler diagnostics for editor saves. Project saves compile the
// whole tree. Only legacy form rules accept a separate UI source field.
import {
  AutomationProjectCompileError, compileAutomationProject,
  type AutomationProject, type CompiledAutomationProject,
} from "../../automations/automation-project.js";
import type { StoredRule } from "../../automations/stored-rule-registration.js";
import { transpileUi } from "../../automations/transpiler.js";
import { BadRequestError } from "../middleware/error-handler.js";

/** Build a BadRequestError that carries transpiler diagnostics in `details`. */
function compilationError(message: string, details: unknown): BadRequestError {
  const err = new BadRequestError(message);
  err.details = details;
  return err;
}

export async function compileProjectForSave(project: AutomationProject): Promise<CompiledAutomationProject> {
  try {
    return await compileAutomationProject(project);
  } catch (error) {
    if (error instanceof AutomationProjectCompileError) {
      throw compilationError("Automation Project compilation failed", error.details);
    }
    throw error;
  }
}

interface ResolvedUi {
  uiSourceValue: string | null;
  compiledUiValue: string | null;
}

/**
 * Resolve `ui_source` / `compiled_ui` shared by create and update. On update,
 * pass `existing` so an omitted (or whitespace-only) uiSource keeps the stored
 * values, while an explicit "" or null clears them. Throws BadRequestError on
 * TSX compile failure.
 */
export function resolveUiSource(
  uiSource: unknown,
  existing?: Pick<StoredRule, "ui_source" | "compiled_ui">,
): ResolvedUi {
  if (uiSource === "" || uiSource === null) {
    return { uiSourceValue: null, compiledUiValue: null };
  }

  if (typeof uiSource === "string" && uiSource.trim()) {
    const uiResult = transpileUi(uiSource);
    if (!uiResult.success) {
      throw compilationError("TSX compilation failed", uiResult.errors);
    }
    return { uiSourceValue: uiSource, compiledUiValue: uiResult.js };
  }

  // uiSource omitted or whitespace-only — keep existing (create resolves to null)
  return {
    uiSourceValue: existing?.ui_source ?? null,
    compiledUiValue: existing?.compiled_ui ?? null,
  };
}
