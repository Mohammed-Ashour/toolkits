/**
 * Saved runs. Each run folder holds `run.json` with everything needed to list the run, show its result
 * and resume it after `/reload` or a restart; the child's conversation file sits next to it.
 */
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentOptions, Confidence, State, ThinkingLevel } from "./text.ts";
import type { ContextLevel, Perspective } from "./perspectives.ts";
import type { RunStats } from "./child.ts";
import type { Tier } from "./models.ts";

export const RECORD_FILE = "run.json";
const VERSION = 1;

export interface RunRecord {
  version: number;
  id: number;
  /** The main session that started the run. Runs come back only in that session. */
  parentSession: string;
  name: string;
  purpose: string;
  cwd: string;
  model: string;
  tier?: Tier;
  thinking: ThinkingLevel;
  pinnedThinking?: ThinkingLevel;
  perspective?: Perspective;
  context: ContextLevel;
  skills: string[];
  options: AgentOptions;
  state: State;
  activity: string;
  output: string;
  started: number;
  ended?: number;
  tokens: number;
  cost: number;
  confidence?: Confidence;
  escalatedFrom?: string;
  fallbackFrom?: string;
  reportPath?: string;
  sessionFile?: string;
  stats: RunStats;
}

/** Writes the record atomically, so a crash never leaves half a file. Storage errors are the caller's. */
export function saveRecord(directory: string, record: Omit<RunRecord, "version">): void {
  const path = join(directory, RECORD_FILE);
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ version: VERSION, ...record })}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

/** One record, or undefined when the file is missing, unreadable or from another version. */
export function readRecord(directory: string): RunRecord | undefined {
  try {
    const value = JSON.parse(readFileSync(join(directory, RECORD_FILE), "utf8"));
    if (!value || typeof value !== "object" || value.version !== VERSION || typeof value.id !== "number") return undefined;
    return value as RunRecord;
  } catch {
    return undefined;
  }
}

/**
 * The saved runs of one main session, oldest first, each with its folder. A run that was still live when
 * its session closed comes back `interrupted`: its process is gone, but a message resumes its conversation.
 */
export function loadRecords(root: string, parentSession: string): { directory: string; record: RunRecord }[] {
  if (!existsSync(root)) return [];
  const found: { directory: string; record: RunRecord }[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = join(root, entry.name);
    const record = readRecord(directory);
    if (!record || record.parentSession !== parentSession) continue;
    if (record.state === "starting" || record.state === "running") {
      record.state = "interrupted";
      record.activity = "Interrupted when the session closed · send a message to resume";
    }
    found.push({ directory, record });
  }
  return found.sort((a, b) => a.record.id - b.record.id);
}
