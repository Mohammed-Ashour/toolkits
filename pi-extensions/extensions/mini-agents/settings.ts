/** The mini-agents settings file: the saved model and the routing settings. */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { parseSettings, type ModelSettings } from "./models.ts";

export interface Defaults { model?: string }

/** Read the saved model. Other keys are left untouched on disk. */
export function readDefaults(path: string): Defaults {
  if (!existsSync(path)) return {};
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("mini-agents settings must be a JSON record");
  const model = Reflect.get(value, "model");
  if (model !== undefined && (typeof model !== "string" || !model.includes("/"))) throw new Error("Invalid saved model; use provider/model-id");
  return model ? { model } : {};
}
/** Saves one key, keeping the rest of the file. Throws on a malformed file rather than overwriting it. */
export function updateSettingsFile(path: string, patch: Record<string, unknown>): void {
  readDefaults(path);
  const previous = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ ...previous, ...patch }, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}
/** `undefined` clears the saved model, so routing applies again. */
export function saveDefault(path: string, value: string | undefined): void {
  updateSettingsFile(path, { model: value });
}
/** Routing settings. Missing or malformed values fall back to defaults; never throws. */
export function readSettings(path: string): ModelSettings {
  try {
    return parseSettings(existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined);
  } catch {
    return parseSettings(undefined);
  }
}
/** Days a finished run's folder is kept, from the settings key `keepRunsDays`. 0 keeps them forever; default 30. */
export function readKeepDays(path: string): number {
  try {
    const value: unknown = existsSync(path) ? Reflect.get(JSON.parse(readFileSync(path, "utf8")), "keepRunsDays") : undefined;
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 30;
  } catch {
    return 30;
  }
}
