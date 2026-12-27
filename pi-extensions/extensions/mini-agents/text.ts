/**
 * Pure text and state helpers for mini-agents: job records, progress text, summaries and the lines the
 * widget and notices show. No Pi runtime calls, so everything here is unit-testable.
 */
import type { AgentSession, SessionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Tier } from "./models.ts";

/** `interrupted`: the run was live when its session closed. A message resumes it from its saved conversation. */
export type State = "starting" | "running" | "done" | "failed" | "cancelled" | "interrupted";
export type Confidence = "high" | "medium" | "low";
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ThemeColor = Parameters<Theme["fg"]>[0];
export type Paint = (color: ThemeColor, text: string) => string;

export interface AgentOptions {
  readOnly?: boolean;
  web?: boolean;
  pr?: boolean;
  tools?: string[];
  /** For writers: `shared` (default) edits the launch checkout; `worktree` works in its own Git worktree and branch. */
  isolation?: "shared" | "worktree";
}

export interface Job {
  name: string;
  instructions: string;
  state: State;
  activity: string;
  output: string;
  log: string[];
  draft: string;
  inbox: string[];
  /** Output tokens and cost, summed over completed model responses. */
  tokens: number;
  cost: number;
  /** Stated by the child's last line, `Confidence: high|medium|low`. Set when the run finishes. */
  confidence?: Confidence;
  /** Why the latest assistant response ended, such as `stop` or `toolUse`. Only `stop` is a complete answer. */
  stopReason?: string;
  session?: AgentSession;
  question?: { text: string; answer: (text: string) => void };
}

export const ICON: Record<State, string> = { starting: "○", running: "●", done: "✓", failed: "✗", cancelled: "■", interrupted: "‖" };
const SPINNER = ["◐", "◓", "◑", "◒"];
export const isLive = (state: State): boolean => state === "starting" || state === "running";
export const STATE_COLOR: Record<State, ThemeColor> = { starting: "accent", running: "accent", done: "success", failed: "error", cancelled: "muted", interrupted: "warning" };
export const TIER_COLOR: Record<Tier, ThemeColor> = { fast: "success", default: "accent", strong: "warning" };
export const THINKING_COLOR: Record<ThinkingLevel, ThemeColor> = {
  off: "thinkingOff", minimal: "thinkingMinimal", low: "thinkingLow", medium: "thinkingMedium",
  high: "thinkingHigh", xhigh: "thinkingXhigh", max: "thinkingMax",
};
/** Verbs for the activity text shown while a tool runs, e.g. `reading parser.ts`. */
const TOOL_VERB: Record<string, string> = {
  read: "reading", grep: "searching", find: "finding", ls: "listing", write: "writing", edit: "editing",
  bash: "running", git_changes: "reading git changes", github_data: "reading GitHub", pr_file: "reading PR file",
  web_search: "searching web", fetch_content: "fetching", source_check: "checking sources",
  get_search_content: "reading web results", web_enable: "enabling web", ask_user: "asking",
};
/** Finished runs kept in memory for status, list and follow-ups. */
const FINISHED_LIMIT = 50;
const LOG_LIMIT = 500;
const CONTEXT_LIMIT = 60_000;

export const NO_OUTPUT = "_No output returned._";

export function makeJob(name: string, purpose: string): Job {
  return { name, instructions: purpose, state: "starting", activity: "Preparing", output: "", log: [], draft: "", inbox: [], tokens: 0, cost: 0 };
}

/** Add one completed model response's output tokens and cost. O(1); missing or non-numeric fields count as zero. */
export function addUsage(job: Pick<Job, "tokens" | "cost">, usage: unknown): void {
  if (!usage || typeof usage !== "object") return;
  const count = (key: string): number => {
    const value = Reflect.get(usage, key);
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  };
  job.tokens += count("output");
  const cost = Reflect.get(usage, "cost");
  const total = cost && typeof cost === "object" ? Reflect.get(cost, "total") : undefined;
  if (typeof total === "number" && Number.isFinite(total)) job.cost += total;
}

/** Short token count: 812, 4.2K, 38K, 1.2M. */
export function compactTokens(tokens: number): string {
  if (!(tokens >= 1000)) return String(Math.max(0, Math.round(tokens)));
  if (tokens < 10_000) return `${(tokens / 1000).toFixed(1)}K`;
  if (tokens < 999_500) return `${Math.round(tokens / 1000)}K`;
  return `${(tokens / 1_000_000).toFixed(1)}M`;
}

/** Output tokens with a down-arrow label, e.g. ↓38K. */
export function tokenLabel(tokens: number): string {
  return `↓${compactTokens(tokens)}`;
}

/** Dollar cost with two decimals. Empty when the cost is zero or unknown. */
export function formatCost(cost: number): string {
  if (!(cost > 0)) return "";
  return cost < 0.005 ? "<$0.01" : `$${cost.toFixed(2)}`;
}

/** What a run shows, copied out of the live run so rendering stays a pure function. */
export interface AgentView {
  id: number; name: string; state: State; activity: string; question?: string;
  model: string; tier?: Tier; thinking: ThinkingLevel; elapsedMs: number; tokens: number; cost: number;
  confidence?: Confidence; escalatedFrom?: string; fallbackFrom?: string;
}
export const CONFIDENCE_COLOR: Record<Confidence, ThemeColor> = { high: "success", medium: "warning", low: "error" };

/** Name the activity for a tool call, e.g. `read` on `src/parser.ts` becomes `reading parser.ts`. */
export function activityFor(tool: string, args: unknown): string {
  const verb = TOOL_VERB[tool] ?? `using ${tool}`;
  const target = args && typeof args === "object" ? Reflect.get(args, "path") ?? Reflect.get(args, "url") : undefined;
  const label = typeof target === "string" && target ? target.split("/").filter(Boolean).pop() || target : "";
  return truncateToWidth(progressText(label ? `${verb} ${label}` : verb), 120);
}

/** Pull readable text out of message content: plain strings, text parts, and tool-call names. */
export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: unknown) => {
    if (typeof part !== "object" || part === null) return "";
    if ("text" in part && typeof part.text === "string" && (!("type" in part) || part.type === "text")) return part.text;
    if ("type" in part && part.type === "toolCall" && "name" in part) return `[called ${String(part.name)}]`;
    return "";
  }).filter(Boolean).join("\n");
}

/** Render the parent conversation for a child, keeping the most recent part. Tool output is left out. */
export function conversationText(messages: SessionContext["messages"], limit = CONTEXT_LIMIT): string {
  const blocks = messages.flatMap((message) => {
    if (message.role === "toolResult") return [];
    const text = "content" in message ? contentText(message.content)
      : "summary" in message && typeof message.summary === "string" ? message.summary : "";
    return text.trim() ? [`[${message.role}]\n${text.trim()}`] : [];
  });
  const all = blocks.join("\n\n");
  return all.length <= limit ? all : `[earlier conversation omitted]\n${all.slice(-limit)}`;
}

/** Remove terminal control sequences and flatten progress text. */
export function progressText(text: string): string {
  return text.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ").trim();
}

/** Format elapsed time compactly, e.g. 59s or 3m12s. */
export function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

/** Append one bounded log entry, dropping the oldest entries first. */
export function addLog(job: Job, entry: string): void {
  job.log.push(entry);
  if (job.log.length > LOG_LIMIT) job.log.splice(0, job.log.length - LOG_LIMIT);
}



/** Longest child answer the parent sees. The full report stays on disk. */
export const SUMMARY_LIMIT = 1500;
const CONFIDENCE_LINE = /^confidence(?:\s+level)?\s*[:=-]\s*(high|medium|low)\b/i;

/**
 * Reads `Confidence: high|medium|low` from the answer's last non-empty line. Tolerates case,
 * list or quote markers and bold or italic marks. Anything else gives undefined.
 */
export function parseConfidence(text: string): Confidence | undefined {
  const last = text.split("\n").map((line) => line.trim()).filter(Boolean).at(-1) ?? "";
  const match = CONFIDENCE_LINE.exec(last.replace(/^[\s*_`>#-]+/, "").replace(/[*_`]/g, "").trim());
  return match ? match[1]!.toLowerCase() as Confidence : undefined;
}

/** A bare `Confidence:` line with no value, which is dropped with the confidence line. */
const BARE_CONFIDENCE = /^confidence(?:\s+level)?\s*[:=-]\s*$/i;

/**
 * The answer without its confidence line, trimmed to `limit` characters. A cut falls at the last
 * paragraph, line or word break in the window's second half. Trimmed text ends with the report path.
 * Empty when nothing is left after the confidence line.
 */
export function boundedSummary(output: string, reportPath?: string, limit = SUMMARY_LIMIT): string {
  const lines = output.replace(/\r\n/g, "\n").trimEnd().split("\n");
  const last = (lines.at(-1) ?? "").trim().replace(/^[\s*_`>#-]+/, "").replace(/[*_`]/g, "").trim();
  if (parseConfidence(output) || BARE_CONFIDENCE.test(last)) lines.pop();
  const body = lines.join("\n").trim();
  if (body.length <= limit) return body;
  const window = body.slice(0, limit);
  const cut = [window.lastIndexOf("\n\n"), window.lastIndexOf("\n"), window.lastIndexOf(" ")]
    .find((index) => index >= limit / 2) ?? limit;
  let head = window.slice(0, cut).trimEnd();
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  // A cut inside a code fence would swallow the rest of the parent's view, so close it.
  if ((head.match(/^[ \t]*```/gm) ?? []).length % 2 === 1) head += "\n```";
  return `${head}\n…${reportPath ? `full report: ${reportPath}` : "trimmed"}`;
}

/** Summarize tool arguments on one line, e.g. `path=src/a.py offset=40`. */
export function describeArgs(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  return Object.entries(args).map(([key, value]) =>
    `${key}=${progressText(typeof value === "string" ? value : JSON.stringify(value))}`)
    .join(" ").slice(0, 200);
}

/** The job's log plus any text the model is still writing. */
export function jobLog(job: Job): string[] {
  return job.draft ? [...job.log, ...job.draft.split("\n").map((line) => `│ ${line}`)] : job.log;
}

/**
 * One line per agent: `◐ #2 review · 1m12s · ↓38K · reading parser.ts`. The model shows only after a retry moved the run, as `↻ model`. A finished agent shows its
 * stated confidence. The activity takes whatever room is left, and the result never exceeds width.
 */
export function agentLine(view: AgentView, width: number, paint: Paint): string {
  const glyph = view.question ? "?" : isLive(view.state) ? SPINNER[Math.floor(view.elapsedMs / 1000) % SPINNER.length]! : ICON[view.state];
  const glyphColor: ThemeColor = view.question ? "warning" : STATE_COLOR[view.state];
  const sep = paint("dim", " · ");
  const parts = [`${paint(glyphColor, glyph)} ${paint("accent", `#${view.id}`)} ${truncateToWidth(view.name, 24)}`];
  if (view.escalatedFrom || view.fallbackFrom) parts.push(paint(view.tier ? TIER_COLOR[view.tier] : "muted", `↻ ${view.model}`));
  parts.push(paint("muted", elapsed(view.elapsedMs)));
  if (view.tokens > 0) parts.push(paint("muted", tokenLabel(view.tokens)));
  if (view.confidence) parts.push(paint(CONFIDENCE_COLOR[view.confidence], view.confidence));
  let line = parts.join(sep);
  const room = width - visibleWidth(line) - visibleWidth(" · ");
  const activity = view.question ? `asks: ${view.question}` : isLive(view.state) || view.state === "interrupted" ? view.activity : "";
  if (activity && room > 0) line += sep + paint(view.question ? "warning" : "muted", truncateToWidth(activity, room));
  return truncateToWidth(line, width);
}

/** Widget height limit: a third of the terminal, at least one line. Six when the terminal size is unknown. */
export function widgetCap(rows: number | undefined): number {
  return rows ? Math.max(1, Math.floor(rows / 3)) : 6;
}

/**
 * The widget above the editor: a totals header when two or more agents are live, then one line per
 * live agent. Never taller than `cap`; rows that don't fit become a `+k more` line.
 */
export function widgetLines(live: AgentView[], width: number, cap: number, paint: Paint): string[] {
  const header: string[] = [];
  if (live.length > 1) {
    const asking = live.filter((view) => view.question).length;
    const tokens = live.reduce((sum, view) => sum + view.tokens, 0);
    const cost = formatCost(live.reduce((sum, view) => sum + view.cost, 0));
    const totals = [`${live.length - asking} running`, ...(asking ? [`${asking} asking`] : []), ...(tokens ? [tokenLabel(tokens)] : []), ...(cost ? [cost] : [])];
    header.push(`${paint("accent", "mini-agents")} ${paint("muted", `· ${totals.join(" · ")} · ctrl+\\ dashboard`)}`);
  }
  const rows = live.map((view) => agentLine(view, width, paint));
  const room = Math.max(1, cap - header.length);
  const shown = rows.length <= room ? rows : [...rows.slice(0, room - 1), paint("muted", `+${rows.length - room + 1} more · ctrl+\\`)];
  return [...header, ...shown].slice(0, Math.max(1, cap)).map((line) => truncateToWidth(line, width));
}

/** Keep the newest `limit` finished runs and drop the rest. Live runs, runs with a pending question and runs with a worktree are never dropped. */
export function pruneRuns<T extends { id: number; ended?: number; job: { state: State; question?: unknown }; resources?: { worktree?: unknown } }>(
  runs: Map<number, T>, limit = FINISHED_LIMIT,
): number[] {
  // A run with a worktree stays reachable until it is applied or discarded.
  const finished = [...runs.values()]
    .filter((run) => !isLive(run.job.state) && !run.job.question && !run.resources?.worktree)
    .sort((a, b) => (b.ended ?? 0) - (a.ended ?? 0));
  const dropped = finished.slice(limit).map((run) => run.id);
  for (const id of dropped) runs.delete(id);
  return dropped;
}

/** The header that leads the completion notice. Plain text, no colors. */
export function completionLine(view: AgentView): string {
  const glyph = view.state === "done" ? "✓" : view.state === "failed" ? "✗" : "■";
  const parts = [`${glyph} #${view.id} ${view.name}`, elapsed(view.elapsedMs)];
  if (view.tokens > 0) parts.push(tokenLabel(view.tokens));
  const cost = formatCost(view.cost);
  if (cost) parts.push(cost);
  parts.push(view.model);
  if (view.confidence) parts.push(`confidence ${view.confidence}`);
  if (view.escalatedFrom) parts.push(`escalated from ${view.escalatedFrom}`);
  if (view.fallbackFrom) parts.push(`fell back from ${view.fallbackFrom}`);
  return parts.join(" · ");
}


/** Keep every result, including errors and partial output. */
export function formatReport(title: string, task: string, jobs: Job[], notes: string[]): string {
  const body = jobs.map((job) => {
    const heading = jobs.length > 1 ? `### ${job.name}\n` : "";
    const status = job.state === "done" ? "" : `**${job.state}:** ${job.activity}\n\n`;
    return `${heading}${status}${job.output || "_No output returned._"}`;
  });
  const quotedTask = task.split("\n").map((line) => `> ${line}`).join("\n");
  return [`## ${title}`, quotedTask, ...body, `---\n${notes.join(" · ")}`].join("\n\n");
}
