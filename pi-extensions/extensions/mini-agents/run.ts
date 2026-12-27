/**
 * The run record the extension keeps for each agent, and the manager interface the tool and the
 * commands use to act on runs.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, ExtensionToolContext, Skill } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { ChildResources, RunStats } from "./child.ts";
import type { ContextLevel } from "./context.ts";
import type { Tier } from "./models.ts";
import { progressText, type AgentOptions, type AgentView, type Job, type ThinkingLevel } from "./text.ts";
import type { AgentDetail } from "./ui.ts";

export interface Run {
  id: number;
  modelId: string;
  /** Purpose tier when routing chose the model. */
  tier?: Tier;
  thinking: ThinkingLevel;
  /** Thinking level the caller chose. It holds through an escalation or fallback. */
  pinnedThinking?: ThinkingLevel;
  /** Started by the model tool, so a bare `wait` covers it. */
  fromModel: boolean;
  /** Model of the first attempt when this run was escalated to a stronger one. At most one escalation. */
  escalatedFrom?: string;
  /** Model that could not serve the run when it moved to another one. At most one fallback. */
  fallbackFrom?: string;
  contextLevel: ContextLevel;
  /** True once the run's final state is recorded, after any retry. Waiters use this, not the state. */
  settled: boolean;
  /** Pending `wait` calls covering this run. Read before it settles to choose the completion notice. */
  awaiters: number;
  /** Messages the parent sent to this run. A run that received any is never escalated. */
  messages: number;
  /** Wall-clock time when the current execution is cut off. */
  deadline?: number;
  /** Set when a retry failed and the first answer was kept. */
  retryFailure?: string;
  /** Set while its worktree is being applied or discarded; messages and the other action wait meanwhile. */
  managing?: "apply" | "discard";
  /** True once the run used its one retry (fallback or escalation), whether or not it succeeded. */
  retried?: boolean;
  /** Skill names the caller chose. A restored run resolves them against the session's skills when resumed. */
  skillNames: string[];
  task: string;
  cwd: string;
  job: Job;
  options: AgentOptions;
  model: Model<Api>;
  resources: ChildResources;
  /** The main session's context, or undefined for a run restored from disk until it is resumed. */
  context?: ExtensionContext;
  directory: string;
  /** Set only after results.md was written successfully; cleared for follow-ups. */
  reportPath?: string;
  started: number;
  /** Set once the run leaves starting/running; cleared when a follow-up restarts it. */
  ended?: number;
  stats: RunStats;
  controller: AbortController;
  done?: Promise<void>;
}
export const START_LIMIT_MS = 60_000;
/** Shortest gap between two progress redraws that change only activity, tokens or time. */
export const UI_INTERVAL_MS = 250;
/** Most agents one model `start` or `wait` call handles. */
export const MAX_BATCH = 6;
export const WAIT_DEFAULT_SECONDS = 300;
export const WAIT_MAX_SECONDS = 1800;
/** A retry needs at least this much of the run's time left. Otherwise the first answer stands. */
export const RETRY_RESERVE_MS = 5 * 60_000;

/** Snapshot one run for rendering. `now` only matters while the run is still live. */
export function agentView(run: Run, now: number): AgentView {
  return {
    id: run.id, name: truncateToWidth(progressText(run.job.name), 80), state: run.job.state,
    activity: progressText(run.job.activity), question: run.job.question ? progressText(run.job.question.text) : undefined,
    model: run.model.id, tier: run.tier, thinking: run.thinking,
    elapsedMs: (run.ended ?? now) - run.started, tokens: run.job.tokens, cost: run.job.cost,
    confidence: run.job.confidence, escalatedFrom: run.escalatedFrom, fallbackFrom: run.fallbackFrom,
  };
}


export interface StartOptions extends Omit<AgentOptions, "isolation"> {
  name: string; purpose: string; model?: string; thinking?: unknown;
  /** `shared` (default) or `worktree`, for writers. */
  isolation?: unknown;
  /** `none`, `project` or `conversation`. */
  context?: unknown;
  /** Skill names the child is told about; `*` for all. */
  skills?: string[];
}
/** A start that passed every check. Nothing has been registered yet. */
export interface Prepared {
  name: string; purpose: string; cwd: string; model: Model<Api>; tier?: Tier; thinking: ThinkingLevel; pinnedThinking?: ThinkingLevel;
  options: AgentOptions; context: ContextLevel; conversation?: string; skills: Skill[];
  parent?: ExtensionToolContext; manual: boolean; ctx: ExtensionContext;
}

/** What the tool and the commands need from the extension's run state. */
export interface Manager {
  runs: Map<number, Run>;
  /** Manual writable starts waiting for the main session's tool call, by one-use token. */
  pendingStarts: Map<string, (ctx: ExtensionToolContext) => void>;
  isClosed(): boolean;
  bindUI(ctx: ExtensionContext): void;
  setSkills(skills: Skill[]): void;
  setPeek(run: Run | undefined): void;
  active(run: Run): boolean;
  prepare(params: StartOptions, ctx: ExtensionContext, parent?: ExtensionToolContext, manual?: boolean): Prepared;
  makeRunDirectory(): string;
  launchRun(plan: Prepared, fromModel: boolean, directory?: string): Run;
  start(params: StartOptions, ctx: ExtensionContext, parent?: ExtensionToolContext, manual?: boolean): Run;
  find(id?: number): Run;
  stop(run: Run): void;
  message(run: Run, text: string, ctx?: ExtensionContext): void;
  ensureMessageable(run: Run): void;
  ensureWriterAvailable(except?: Run): void;
  /** Applies a settled worktree run's branch to the launch checkout, uncommitted. */
  apply(run: Run): Promise<{ files: string[]; conflicts: string[] }>;
  /** Removes a settled run's worktree and deletes its branch. */
  discard(run: Run): Promise<{ branchDeleted: boolean }>;
  /** True when a run's worktree holds work not applied yet. */
  unapplied(run: Run): Promise<boolean>;
  summary(run: Run): Record<string, unknown>;
  briefView(run: Run): Record<string, unknown>;
  answerOf(run: Run): string | undefined;
  waitRuns(ids: number[], timeoutMs: number, signal?: AbortSignal, progress?: (line: string) => void, any?: boolean): Promise<"done" | "question" | "timeout">;
  dashboardRows(): AgentView[];
  dashboardDetail(id: number): AgentDetail | undefined;
}
