// scripts/h6/event-load-files.mjs — what scripts/h6/event-load.mjs may create and remove on
// disk, and the options it accepts, checked before it touches anything. Unit tested in
// event-load-files.test.mjs.
//
// The results directory (--out) must be new or empty, so no result can overwrite or sit
// beside an unrelated file. The databases of each run live in one scratch directory that this
// run creates inside it (so on the same disk as the results, as SQLite's fsync cost is part
// of what is measured), and cleanup removes that directory and nothing else.
import fs from "node:fs";
import path from "node:path";

export const ONLY_PARTS = Object.freeze(["probe", "screen", "overload", "scenarios"]);
export const SCRATCH_PREFIX = ".event-load-sites-";

/**
 * Problems with the options, one line each; [] when they are usable. `only` is --only's
 * value or ""; `numbers` maps an option to its parsed value and smallest allowed value;
 * `lists` maps an option to its parsed list of positive numbers.
 */
export function optionErrors({ only = "", numbers = {}, lists = {}, benchmark = false, stress = false }) {
  const errors = [];
  if (only && !ONLY_PARTS.includes(only)) errors.push(`--only ${only}: expected one of ${ONLY_PARTS.join(", ")}`);
  if (only === "overload" && (benchmark || stress)) errors.push(`--only overload does not apply to ${benchmark ? "--benchmark" : "--stress"}`);
  for (const [name, [value, min]] of Object.entries(numbers)) {
    if (!Number.isFinite(value) || value < min) errors.push(`${name} ${Number.isNaN(value) ? "is not a number" : value}: must be a number of at least ${min}`);
  }
  for (const [name, values] of Object.entries(lists)) {
    if (!Array.isArray(values) || values.length === 0) errors.push(`${name}: expected a comma-separated list of positive numbers`);
  }
  return errors;
}

/** Create the results directory, or accept an existing empty one; refuse anything else. */
export function prepareOut(out) {
  if (fs.existsSync(out)) {
    if (!fs.statSync(out).isDirectory()) throw new Error(`--out ${out} exists and is not a directory`);
    const entries = fs.readdirSync(out);
    if (entries.length) throw new Error(`--out ${out} is not empty (${entries.slice(0, 3).join(", ")}${entries.length > 3 ? ", ..." : ""}); choose a new directory`);
    return { created: false };
  }
  fs.mkdirSync(out, { recursive: true });
  return { created: true };
}

/** The run's own scratch directory, unique, inside the results directory. */
export function createScratch(out) {
  return fs.mkdtempSync(path.join(out, SCRATCH_PREFIX));
}

/** Remove the scratch directory this run created, and refuse any other path. */
export function removeScratch(out, scratch) {
  const resolved = path.resolve(scratch);
  if (path.dirname(resolved) !== path.resolve(out) || !path.basename(resolved).startsWith(SCRATCH_PREFIX)) {
    throw new Error(`refusing to remove ${scratch}: not this run's scratch directory in ${out}`);
  }
  fs.rmSync(resolved, { recursive: true, force: true });
}
