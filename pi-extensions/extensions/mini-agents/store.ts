/**
 * Saved runs. Each run folder holds `run.json` with everything needed to list the run, show its result
 * and resume it after `/reload` or a restart; the child's conversation file sits next to it.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentOptions, Confidence, State, ThinkingLevel } from "./text.ts";
import type { ContextLevel } from "./context.ts";
import type { RunStats } from "./child.ts";
import type { PrSnapshot } from "./github.ts";
import type { Tier } from "./models.ts";
import type { Worktree } from "./worktree.ts";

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
  context: ContextLevel;
  /** Skill names the caller chose, resolved against the session's skills when the run resumes. */
  skills: string[];
  options: AgentOptions;
  /** The pinned PR a `pr` run reviews, so a resumed run keeps reading the same revision. */
  prSnapshot?: PrSnapshot;
  /** The worktree and branch of an isolation `worktree` writer, until it is discarded. */
  worktree?: Worktree;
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

const STATES = ["starting", "running", "done", "failed", "cancelled", "interrupted"];
const CONTEXTS = ["none", "project", "conversation"];
const isText = (value: unknown): value is string => typeof value === "string";
const isCount = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value);

/** True when a parsed record has every field restore relies on, with the right types. */
export function validRecord(value: unknown): value is RunRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  const stats = r.stats as Record<string, unknown> | null;
  return r.version === VERSION && Number.isInteger(r.id) && (r.id as number) > 0
    && [r.parentSession, r.name, r.purpose, r.cwd, r.model, r.thinking, r.activity, r.output].every(isText)
    && STATES.includes(r.state as string) && CONTEXTS.includes(r.context as string)
    && Array.isArray(r.skills) && r.skills.every(isText) && !!r.options && typeof r.options === "object"
    && isCount(r.started) && isCount(r.tokens) && isCount(r.cost)
    && (r.worktree === undefined || !!r.worktree && typeof r.worktree === "object" && ["path", "branch", "base", "checkout"].every((key) => isText((r.worktree as Record<string, unknown>)[key])))
    && !!stats && typeof stats === "object" && ["turns", "modelMs", "toolMs", "tools", "inputTokens", "outputTokens"].every((key) => isCount(stats[key]));
}

/** The parsed `run.json` in a folder, or undefined when it is missing or not JSON. */
function readJson(directory: string): unknown {
  try { return JSON.parse(readFileSync(join(directory, RECORD_FILE), "utf8")); } catch { return undefined; }
}

/** One valid record, or undefined when the file is missing, unreadable, from another version or malformed. */
export function readRecord(directory: string): RunRecord | undefined {
  const value = readJson(directory);
  return validRecord(value) ? value : undefined;
}

/**
 * The saved runs of one main session, oldest first, each with its folder, and the highest run ID the
 * session has used, counting records that are malformed, so a new run never reuses an ID. A run that was
 * still live when its session closed comes back `interrupted`: a message resumes its conversation, or
 * restarts it from its purpose when it closed before its first model request.
 */
export function loadRecords(root: string, parentSession: string): { records: { directory: string; record: RunRecord }[]; maxId: number } {
  const records: { directory: string; record: RunRecord }[] = [];
  let maxId = 0;
  if (!existsSync(root)) return { records, maxId };
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = join(root, entry.name);
    const value = readJson(directory) as Record<string, unknown> | undefined;
    if (!value || typeof value !== "object" || value.parentSession !== parentSession) continue;
    if (Number.isInteger(value.id)) maxId = Math.max(maxId, value.id as number);
    if (!validRecord(value)) continue;
    const record = value;
    if (record.state === "starting" || record.state === "running") {
      record.state = "interrupted";
      record.activity = "Interrupted when the session closed · send a message to resume";
    }
    records.push({ directory, record });
  }
  records.sort((a, b) => a.record.id - b.record.id);
  return { records, maxId };
}

/** Extension instances alive in this process, by ownership token. Shared across reloads of this module. */
const liveOwners: Set<string> = ((globalThis as Record<symbol, unknown>)[Symbol.for("mini-agents.owners")] ??= new Set<string>()) as Set<string>;

const ownerPath = (root: string, parentSession: string): string => join(root, ".owners", `${parentSession.replace(/[^\w.-]/g, "_")}.json`);
const processAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
};

/**
 * Claims a main session's saved runs for one extension instance, so two Pi processes (or two instances in
 * one) never both resume or number the same runs. Returns the live owner's PID when another holds them; a
 * claim left by a process or instance that is gone is taken over.
 */
export function claimRuns(root: string, parentSession: string, token: string): { owned: true } | { owned: false; pid: number } {
  const path = ownerPath(root, parentSession);
  try {
    const owner = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown; token?: unknown };
    const pid = typeof owner.pid === "number" ? owner.pid : 0;
    const alive = pid === process.pid ? liveOwners.has(String(owner.token)) : pid > 0 && processAlive(pid);
    if (alive && owner.token !== token) return { owned: false, pid };
  } catch { /* no claim yet, or an unreadable one: take it */ }
  mkdirSync(join(root, ".owners"), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify({ pid: process.pid, token }), { mode: 0o600 });
  renameSync(temporary, path);
  liveOwners.add(token);
  return { owned: true };
}

/** Gives up a claim made with `claimRuns`. Another instance's claim is left alone. */
export function releaseRuns(root: string, parentSession: string, token: string): void {
  liveOwners.delete(token);
  const path = ownerPath(root, parentSession);
  try {
    if (JSON.parse(readFileSync(path, "utf8")).token === token) rmSync(path, { force: true });
  } catch { /* already gone */ }
}

/**
 * Deletes run folders older than `keepDays`, by when the run ended (or, for a folder without a record,
 * when it last changed). Never deletes a live or interrupted run, or one with a worktree that still holds
 * work. `keepDays` 0 keeps everything. Returns how many folders were deleted; a folder that can't be
 * deleted is skipped.
 */
export function pruneRunFolders(root: string, keepDays: number, now = Date.now()): number {
  if (!(keepDays > 0) || !existsSync(root)) return 0;
  const cutoff = now - keepDays * 86_400_000;
  let removed = 0;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const directory = join(root, entry.name);
    // A worktree folder may hold work, whatever the record says (or if there is none): Git cleanup is discard's job.
    if (existsSync(join(directory, "worktree"))) continue;
    const value = readJson(directory) as Record<string, unknown> | undefined;
    let finished: number;
    if (value && typeof value === "object") {
      if (!["done", "failed", "cancelled"].includes(value.state as string) || value.worktree) continue;
      finished = typeof value.ended === "number" ? value.ended : typeof value.started === "number" ? value.started : now;
    } else {
      try { finished = statSync(directory).mtimeMs; } catch { continue; }
    }
    if (finished >= cutoff) continue;
    try { rmSync(directory, { recursive: true, force: true }); removed++; } catch { /* skipped */ }
  }
  return removed;
}
