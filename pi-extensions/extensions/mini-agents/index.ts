/**
 * mini-agents: named background agents inside the main Pi session. This file wires the runs to Pi's
 * tool, command, widget and session events; child.ts runs one child, store.ts saves runs, text.ts and
 * ui.ts render them, and config.ts owns the settings.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  buildSessionContext, getAgentDir, ModelRuntime,
  type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type ExtensionToolContext, type Skill,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import { emptyStats, isProviderFailure, runJob, runLimitMs, START_TOOL, statsLine, uncallableTools, workspaceContext, type ChildResources, type RunStats } from "./child.ts";
import { createConfig, overlayOptions } from "./config.ts";
import { readGithubPr } from "./github.ts";
import { alwaysDenied, classify, keyOf, nextTier, pickModel, THINKING_LEVELS, type ModelInfo, type Tier } from "./models.ts";
import { parseContext, selectSkills, type ContextLevel } from "./context.ts";
import { configOptions } from "./routing.ts";
import { readDefaults, readSettings } from "./settings.ts";
import { claimRuns, loadRecords, releaseRuns, saveRecord } from "./store.ts";
import {
  addLog, boundedSummary, completionLine, contentText, conversationText, formatReport, ICON, isLive, jobLog, makeJob, NO_OUTPUT,
  parseConfidence, progressText, pruneRuns, widgetCap, widgetLines,
  type AgentOptions, type AgentView, type Job, type ThinkingLevel,
} from "./text.ts";
import { createDashboard, createPeekView, messageCard, type AgentDetail, type DashboardAction } from "./ui.ts";

export * from "./child.ts";
export * from "./context.ts";
export * from "./settings.ts";
export * from "./store.ts";
export * from "./text.ts";
export * from "./ui.ts";

interface Run {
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
const START_LIMIT_MS = 60_000;
/** Shortest gap between two progress redraws that change only activity, tokens or time. */
const UI_INTERVAL_MS = 250;
/** Most agents one model `start` or `wait` call handles. */
const MAX_BATCH = 6;
const WAIT_DEFAULT_SECONDS = 300;
const WAIT_MAX_SECONDS = 1800;
/** A retry needs at least this much of the run's time left. Otherwise the first answer stands. */
const RETRY_RESERVE_MS = 5 * 60_000;

/** Snapshot one run for rendering. `now` only matters while the run is still live. */
function agentView(run: Run, now: number): AgentView {
  return {
    id: run.id, name: truncateToWidth(progressText(run.job.name), 80), state: run.job.state,
    activity: progressText(run.job.activity), question: run.job.question ? progressText(run.job.question.text) : undefined,
    model: run.model.id, tier: run.tier, thinking: run.thinking,
    elapsedMs: (run.ended ?? now) - run.started, tokens: run.job.tokens, cost: run.job.cost,
    confidence: run.job.confidence, escalatedFrom: run.escalatedFrom, fallbackFrom: run.fallbackFrom,
  };
}

/** What `/mini-agents [flags] <name>: <purpose>` asks for. */
export interface StartCommand {
  name: string; purpose: string; readOnly?: false; web?: true; pr: boolean;
  context?: string; skills?: string[];
}
/**
 * Parses a start command. `--context` and `--skills` take the next word, or a double-quoted
 * phrase; `--write`, `--web` and `--pr` stand alone. Everything else is `name: purpose`.
 */
export function parseStartCommand(args: string): StartCommand {
  const words = [...args.trim().matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]!);
  const valued: Record<string, string | undefined> = {};
  const flags = new Set<string>();
  const rest: string[] = [];
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!;
    if (["--context", "--skills"].includes(word)) {
      const value = words[++index];
      if (!value) throw new Error(`${word} needs a value.`);
      valued[word] = value;
    } else if (["--write", "--web", "--pr"].includes(word)) flags.add(word);
    else rest.push(word);
  }
  const request = rest.join(" ");
  const separator = request.indexOf(":");
  if (separator < 1) throw new Error("Use <name>: <purpose>, for example tests: check parser coverage.");
  return {
    name: request.slice(0, separator).trim(), purpose: request.slice(separator + 1).trim(), pr: flags.has("--pr"),
    ...(flags.has("--write") ? { readOnly: false as const } : {}), ...(flags.has("--web") ? { web: true as const } : {}),
    ...(valued["--context"] ? { context: valued["--context"] } : {}),
    ...(valued["--skills"] ? { skills: valued["--skills"].split(",").map((name) => name.trim()).filter(Boolean) } : {}),
  };
}

export default function miniAgents(pi: ExtensionAPI): void {
  const runs = new Map<number, Run>();
  const pendingStarts = new Map<string, (ctx: ExtensionToolContext) => void>();
  const configPath = join(getAgentDir(), "mini-agents-models.json");
  const { configCommand } = createConfig(configPath);
  const runsRoot = join(getAgentDir(), "mini-agents-runs");
  let nextId = 1;
  let shuttingDown = false;
  /**
   * The main session's ID, set only when this instance may save its runs: the session is saved to disk and
   * no other live instance owns its runs. Runs are saved under it and come back when it is reloaded or resumed.
   */
  let parentSession: string | undefined;
  const ownerToken = randomUUID();
  let skills: Skill[] = [];
  let uiContext: ExtensionContext | undefined;
  let clock: ReturnType<typeof setInterval> | undefined;
  let peekTarget: Run | undefined;
  /** Pending `wait` calls. Each re-checks its runs on every state change, so no polling. */
  const waiters = new Set<() => void>();
  /** Questions a `wait` has already returned. Each question is reported once, so later waits block on it. */
  const reported = new WeakSet<object>();
  const checkWaiters = (): void => { for (const check of [...waiters]) check(); };
  /** Marks a run's final state as recorded and wakes waiters. */
  function markSettled(run: Run): void { run.settled = true; persist(run); checkWaiters(); }
  /**
   * Saves the run's record so it can be listed and resumed after a restart. A storage failure is reported
   * once per run and never fails the run itself.
   */
  const persistFailed = new WeakSet<Run>();
  function persist(run: Run): void {
    if (!parentSession) return;
    try {
      saveRecord(run.directory, {
        id: run.id, parentSession, name: run.job.name, purpose: run.task, cwd: run.cwd, model: run.modelId, tier: run.tier,
        thinking: run.thinking, pinnedThinking: run.pinnedThinking, context: run.contextLevel,
        skills: run.skillNames, options: run.options, prSnapshot: run.resources.prSnapshot, state: run.job.state,
        activity: run.job.activity, output: run.job.output, started: run.started, ended: run.ended, tokens: run.job.tokens,
        cost: run.job.cost, confidence: run.job.confidence, escalatedFrom: run.escalatedFrom, fallbackFrom: run.fallbackFrom,
        reportPath: run.reportPath, sessionFile: run.resources.sessionFile, stats: run.stats,
      });
    } catch (error) {
      if (persistFailed.has(run)) return;
      persistFailed.add(run);
      uiContext?.ui.notify(`Mini-agent #${run.id} could not be saved: ${progressText(String(error))}`, "warning");
    }
  }
  /** Writes a failure report and publishes its path only after both files exist. */
  function writeFailureReport(run: Run, error: unknown): void {
    const reportPath = join(run.directory, "results.md");
    const report = formatReport(`Mini-agent #${run.id} · ${run.job.name} · ${run.modelId}`, run.task, [run.job], [
      `launch directory \`${run.cwd}\``, `report \`${reportPath}\``, `log \`${join(run.directory, "agent.log")}\``,
      `trace \`${join(run.directory, "trace.jsonl")}\``, `failed: ${progressText(String(error))}`,
    ]);
    try {
      writeFileSync(join(run.directory, "agent.log"), `${jobLog(run.job).join("\n")}\n`, { mode: 0o600 });
      writeFileSync(reportPath, report, { mode: 0o600 });
      run.reportPath = reportPath;
    } catch { /* Storage failure leaves reportPath unset rather than pointing at a missing file. */ }
  }

  const active = (run: Run): boolean => isLive(run.job.state);
  const summary = (run: Run) => ({
    id: run.id, name: run.job.name, purpose: run.task, state: run.job.state, context: run.contextLevel,
    activity: run.job.activity, model: run.modelId, tier: run.tier, thinking: run.thinking, options: run.options, cwd: run.cwd,
    tokens: run.job.tokens, cost: Math.round(run.job.cost * 1e4) / 1e4, stats: statsLine(run.stats),
    confidence: run.job.confidence, escalatedFrom: run.escalatedFrom, fallbackFrom: run.fallbackFrom, note: noteOf(run),
    question: run.job.question?.text, reportPath: run.reportPath,
  });
  /** Why a run kept its first answer: a retry that failed. */
  const noteOf = (run: Run): string | undefined => run.retryFailure;
  /** The parent's compact view of a run in `wait` results: state, cost, confidence and a bounded answer. */
  function briefView(run: Run) {
    const note = noteOf(run);
    return {
      id: run.id, name: run.job.name, state: run.job.state, model: run.modelId, tier: run.tier,
      escalatedFrom: run.escalatedFrom, fallbackFrom: run.fallbackFrom, tokens: run.job.tokens, cost: Math.round(run.job.cost * 1e4) / 1e4,
      confidence: run.job.confidence, summary: answerOf(run), question: run.job.question?.text,
      activity: active(run) ? progressText(run.job.activity) : undefined, reportPath: run.reportPath,
      ...(note ? { note } : {}),
    };
  }
  function find(id?: number): Run {
    const run = id === undefined ? undefined : runs.get(id);
    if (!run) throw new Error("Unknown mini-agent ID. Use mini_agents list or /mini-agents list.");
    return run;
  }
  /** When the widgets were last drawn, the pending throttled redraw, and what each widget last showed. */
  let drawnAt = 0;
  let drawTimer: ReturnType<typeof setTimeout> | undefined;
  let drawnStructure: string | undefined;
  let drawnWidget: string | undefined;
  let drawnPeek: string | undefined;
  function refresh(): void {
    // Questions and state changes wake waiters even outside the TUI, where nothing is drawn.
    checkWaiters();
    if (shuttingDown || uiContext?.mode !== "tui") return;
    const now = Date.now();
    settle(now);
    // Only agents that can still change are shown. A pending question keeps the state live, so `active` covers it.
    const live = [...runs.values()].filter(active);
    // The clock runs only while the widget or the peek panel can change.
    if (live.length || peekTarget && active(peekTarget)) clock ??= setInterval(refresh, 1000);
    else { clearInterval(clock); clock = undefined; }
    // Agents starting, finishing or asking redraw at once. Activity, token and time changes arrive with
    // every tool call and response, so they redraw at most every UI_INTERVAL_MS: each redraw is a TUI frame.
    const structure = `${live.map((run) => `${run.id}:${run.job.state}:${run.job.question ? "?" : ""}`).join(",")}|${peekTarget?.id ?? ""}`;
    if (structure === drawnStructure && now - drawnAt < UI_INTERVAL_MS) {
      drawTimer ??= setTimeout(() => { drawTimer = undefined; refresh(); }, UI_INTERVAL_MS - (now - drawnAt));
      return;
    }
    clearTimeout(drawTimer);
    drawTimer = undefined;
    drawnAt = now;
    drawnStructure = structure;
    draw(uiContext, live.map((run) => agentView(run, now)));
  }
  /** Sets each widget only when what it shows has changed. Elapsed time counts in whole seconds, as shown. */
  function draw(ctx: ExtensionContext, shown: AgentView[]): void {
    const widgetKey = JSON.stringify(shown.map((view) => ({ ...view, elapsedMs: Math.floor(view.elapsedMs / 1000) })));
    if (widgetKey !== drawnWidget) {
      drawnWidget = widgetKey;
      ctx.ui.setWidget("mini-agents", shown.length ? (tui, theme) => ({
        render: (width: number) => widgetLines(shown, width, widgetCap(tui.terminal?.rows), (color, text) => theme.fg(color, text)),
        invalidate(): void {},
      }) : undefined);
    }
    const run = peekTarget;
    const peekKey = run ? `${run.id}|${run.job.state}|${run.job.activity}|${run.job.log.length}|${run.job.log.at(-1)}|${run.job.draft.length}|${run.job.question?.text ?? ""}` : "";
    if (peekKey === drawnPeek) return;
    drawnPeek = peekKey;
    ctx.ui.setWidget("mini-agents-peek", run ? (_tui, theme) => ({
      render: (width: number) => [
        theme.fg("accent", `${ICON[run.job.state]} #${run.id} ${run.job.name} · ${progressText(run.job.activity)}`),
        ...jobLog(run.job).flatMap((line) => wrapTextWithAnsi(progressText(line) || " ", Math.max(1, width))).slice(-8),
        ...(run.job.question ? [theme.fg("warning", `Question: ${progressText(run.job.question.text)}`)] : []),
        theme.fg("muted", `Keep typing · /mini-agents message ${run.id} <text> · /mini-agents peek close`),
      ].map((line) => truncateToWidth(line, width)),
      invalidate(): void {},
    }) : undefined);
  }
  function bindUI(ctx: ExtensionContext): void {
    // A new UI context starts with no widgets of ours, so the next refresh draws in full.
    if (ctx !== uiContext) { drawnStructure = drawnWidget = drawnPeek = undefined; }
    uiContext = ctx;
    refresh();
  }
  /** Stamp when each finished run stopped, so its elapsed time stays fixed. */
  function settle(now: number): void {
    for (const run of runs.values()) if (run.ended === undefined && !active(run)) run.ended = now;
    const dropped = pruneRuns(runs);
    if (peekTarget && dropped.includes(peekTarget.id)) peekTarget = undefined;
  }
  /** Live agents first, then the rest, most recently finished first. */
  function dashboardRows(): AgentView[] {
    const now = Date.now();
    settle(now);
    const all = [...runs.values()];
    return [...all.filter(active), ...all.filter((run) => !active(run)).sort((a, b) => b.ended! - a.ended!)]
      .map((run) => agentView(run, now));
  }
  /** The dashboard's detail pane for one run. */
  function dashboardDetail(id: number): AgentDetail | undefined {
    const run = runs.get(id);
    if (!run) return undefined;
    const recent = active(run) ? jobLog(run.job).slice(-6).map(progressText)
      : run.job.state === "done" ? boundedSummary(run.job.output, run.reportPath, 600).split("\n").filter((line) => line.trim())
      : [run.job.activity];
    return { purpose: run.task, context: run.contextLevel, skills: run.skillNames, stats: statsLine(run.stats), recent };
  }
  function ensureWriterAvailable(except?: Run): void {
    if ([...runs.values()].some((run) => run !== except && run.options.readOnly === false && active(run))) {
      throw new Error("A writable mini-agent is already active. Wait or stop it before starting another writer.");
    }
  }

  type Route = { model: Model<Api>; tier: Tier; thinking: ThinkingLevel };
  /** The main session's context for a run: its own, or the current UI's for a restored run. */
  function contextOf(run: Run): ExtensionContext {
    const ctx = run.context ?? uiContext;
    if (!ctx) throw new Error("No main-session context is available for this run.");
    return ctx;
  }

  /** One model attempt. Failures end as failed or cancelled state; this never throws. */
  async function attempt(run: Run, prompt: string): Promise<void> {
    try {
      const runtime = await ModelRuntime.create();
      run.controller.signal.throwIfAborted();
      const registry = contextOf(run).modelRegistry;
      const native = registry.getProvider(run.model.provider);
      if (native) runtime.registerNativeProvider(native);
      const configured = registry.getRegisteredProviderConfig(run.model.provider);
      if (configured) runtime.registerProvider(run.model.provider, configured);
      const model = runtime.getModel(run.model.provider, run.model.id);
      if (!model) throw new Error(`Model ${run.modelId} cannot run in a child session.`);
      if (run.options.pr && !run.resources.prSnapshot) {
        run.job.activity = "Fetching PR snapshot";
        refresh();
        run.resources.prSnapshot = await readGithubPr(run.task, run.directory, run.cwd, run.controller.signal);
        if (!run.resources.prSnapshot) throw new Error("No PR resolved. Supply a PR URL, PR number or current PR in the purpose.");
      }
      await runJob(run.job, run.options, prompt, run.cwd, model, runtime, run.controller.signal, refresh, run.resources, run.stats);
    } catch (error) {
      run.job.state = run.controller.signal.aborted ? "cancelled" : "failed";
      run.job.activity = progressText(String(run.controller.signal.aborted ? run.controller.signal.reason : error));
      addLog(run.job, run.job.activity);
      run.job.session?.dispose();
      run.job.session = undefined;
    }
    run.job.confidence = run.job.state === "done" ? parseConfidence(run.job.output) : undefined;
  }

  /** Whether a retry still fits: not closing, not cancelled, and enough of the run's time left. */
  const canRetry = (run: Run): boolean =>
    !shuttingDown && !run.controller.signal.aborted && (run.deadline ?? 0) - Date.now() >= RETRY_RESERVE_MS;

  /**
   * The one fallback: a run that failed because its model or provider could not serve it (quota, auth,
   * retired model, overload) moves once to another model, on another provider first. A writer moves only
   * if it has not run a tool yet, so no edit is repeated. Works the same for every provider.
   */
  function fallbackRoute(run: Run, toolsBefore: number): Route | undefined {
    // A follow-up continues a conversation another model can't see, so only a run's first execution falls back.
    if (!canRetry(run) || run.retried || run.messages || run.job.state !== "failed" || !isProviderFailure(run.job.activity)) return undefined;
    if (run.options.readOnly === false && run.stats.tools > toolsBefore) return undefined;
    const settings = { ...readSettings(configPath), routing: true };
    const failed = run.model;
    const others = contextOf(run).modelRegistry.getAvailable().filter((model) => keyOf(model) !== run.modelId && !alwaysDenied(model));
    const tier = run.tier ?? classify(run.task).tier;
    for (const pool of [others.filter((model) => model.provider !== failed.provider), others]) {
      try {
        const pick = pickModel({ purpose: run.task, models: pool as ModelInfo[], contextTokens: Math.ceil((run.task.length + (run.resources.conversation?.length ?? 0)) / 4), settings, forceTier: tier });
        const model = pick && pool.find((candidate) => keyOf(candidate) === keyOf(pick.model));
        if (pick && model) return { model, tier: pick.tier, thinking: pick.thinking };
      } catch { /* routing never blocks: try the next pool */ }
    }
    return undefined;
  }

  /**
   * The one escalation, on the next tier up. Only a routed, read-only run's first execution, with no
   * messages from the parent, that failed (not cancelled) or, from fast only, finished with low
   * confidence. Never from strong, after a fallback, or with under five minutes of its time left.
   */
  function escalationRoute(run: Run): Route | undefined {
    if (!canRetry(run) || !run.tier || run.options.readOnly === false || run.retried || run.messages) return undefined;
    const unsure = run.job.state === "done" && run.job.confidence === "low" && run.tier === "fast";
    if (run.job.state !== "failed" && !unsure) return undefined;
    const tier = nextTier(run.tier);
    if (!tier) return undefined;
    const ctx = contextOf(run);
    // The tier's own pick from the full pool. Only if that is the model that just failed do we choose again without it.
    const available = ctx.modelRegistry.getAvailable();
    const others = available.filter((model) => keyOf(model) !== run.modelId);
    for (const pool of [available, others]) {
      const route = routeByPurpose(run.task, pool, ctx.model, run.resources.conversation, tier);
      if (route && keyOf(route.model) !== run.modelId) return route;
    }
    return undefined;
  }

  /** The bounded answer for the parent: the trimmed final answer, or the error when there is none. */
  function answerOf(run: Run): string | undefined {
    if (run.job.output.trim()) return boundedSummary(run.job.output, run.reportPath) || NO_OUTPUT;
    return active(run) ? undefined : progressText(run.job.activity);
  }

  /**
   * One retry on another model, keeping the run's ID, elapsed time, tokens and cost. A retry that fails
   * keeps the first attempt: its answer, done with low confidence, when it had finished. The retry's
   * failure is recorded in the log and report.
   */
  async function retry(run: Run, route: Route, prompt: string, kind: "escalation" | "fallback"): Promise<void> {
    const first = { model: run.model, modelId: run.modelId, tier: run.tier, thinking: run.thinking, state: run.job.state, output: run.job.output,
      activity: run.job.activity, sessionFile: run.resources.sessionFile };
    run.retried = true;
    if (kind === "escalation") run.escalatedFrom = run.modelId; else run.fallbackFrom = run.modelId;
    run.model = route.model;
    run.modelId = keyOf(route.model);
    run.tier = route.tier;
    run.thinking = run.pinnedThinking ?? route.thinking;
    run.resources.thinkingLevel = run.thinking;
    run.job.session?.dispose();
    run.job.session = undefined;
    run.resources.sessionFile = undefined;
    run.job.state = "starting";
    run.job.activity = kind === "escalation" ? `Escalating to ${route.tier}` : `Falling back to ${run.modelId}`;
    run.job.output = "";
    run.job.draft = "";
    run.job.confidence = undefined;
    run.ended = undefined;
    addLog(run.job, kind === "escalation" ? `↻ escalated from ${run.escalatedFrom} to ${run.modelId}` : `↻ ${first.modelId} could not serve the run (${first.activity}); falling back to ${run.modelId}`);
    refresh();
    await attempt(run, prompt);
    if ((run.job.state as string) === "done") return;
    const failedOn = run.modelId;
    run.model = first.model; run.modelId = first.modelId; run.tier = first.tier; run.thinking = first.thinking;
    run.resources.thinkingLevel = first.thinking; run.escalatedFrom = undefined; run.fallbackFrom = undefined;
    // The kept answer's conversation is the one a follow-up continues.
    run.resources.sessionFile = first.sessionFile;
    run.job.output = first.output || run.job.output;
    run.retryFailure = `retry on ${failedOn} failed: ${run.job.activity}`;
    addLog(run.job, run.retryFailure);
    if (first.state === "done" && !run.controller.signal.aborted) {
      run.job.state = "done";
      run.job.activity = "Finished";
      run.job.confidence = "low";
    }
  }

  async function execute(run: Run, prompt: string): Promise<void> {
    // A safety cutoff for hung runs, not a budget: it cancels the run and keeps what it has.
    const cap = runLimitMs();
    run.deadline = Date.now() + cap;
    const label = cap % 60_000 === 0 ? `${cap / 60_000} minutes` : `${cap} ms`;
    const timer = setTimeout(() => { run.controller.abort(`Stopped after the ${label} run time limit`); refresh(); }, cap);
    let awaited = false;
    try {
      const toolsBefore = run.stats.tools;
      await attempt(run, prompt);
      const fallback = fallbackRoute(run, toolsBefore);
      if (fallback) await retry(run, fallback, prompt, "fallback");
      const escalation = escalationRoute(run);
      if (escalation) await retry(run, escalation, prompt, "escalation");
    } finally {
      clearTimeout(timer);
    }
    // Write the report before releasing waiters so a storage failure still marks the run failed.
    run.ended ??= Date.now();
    const reportPath = join(run.directory, "results.md");
    const note = noteOf(run);
    const report = formatReport(`Mini-agent #${run.id} · ${run.job.name} · ${run.modelId}`, run.task, [run.job], [
      `launch directory \`${run.cwd}\``, `report \`${reportPath}\``, `log \`${join(run.directory, "agent.log")}\``,
      `trace \`${join(run.directory, "trace.jsonl")}\``, statsLine(run.stats),
      `context ${run.contextLevel}`,
      ...(run.escalatedFrom ? [`escalated from ${run.escalatedFrom}`] : []),
      ...(run.fallbackFrom ? [`fell back from ${run.fallbackFrom}`] : []),
      ...(note ? [note] : []),
    ]);
    writeFileSync(join(run.directory, "agent.log"), `${jobLog(run.job).join("\n")}\n`, { mode: 0o600 });
    writeFileSync(reportPath, report, { mode: 0o600 });
    run.reportPath = reportPath;
    // Read before markSettled, which resolves waits and clears their awaiter count.
    awaited = run.awaiters > 0;
    markSettled(run);
    if (shuttingDown) return;
    const header = completionLine(agentView(run, run.ended));
    // A pending wait already returns the answer, so the chat gets only the header and report path.
    // Notices sent with triggerTurn:false still enter the model context, so repeating it wastes tokens.
    const content = awaited ? `${header}\n\nReport: ${reportPath}` : (() => {
      // The parent gets a bounded brief. The full report stays in results.md.
      const status = run.job.state === "done" ? "" : `**${run.job.state}:** ${run.job.activity}\n\n`;
      const answer = (run.job.output.trim() && boundedSummary(run.job.output, reportPath)) || NO_OUTPUT;
      return `${header}\n\n${note ? `${note}\n\n` : ""}${status}${answer}`;
    })();
    pi.sendMessage({ customType: "mini-agents-results", content, display: true,
      details: { ...summary(run), reportPath } }, { triggerTurn: false });
    // The result is already in the chat; only a run that didn't finish also gets a toast.
    if (run.job.state !== "done") uiContext?.ui.notify(`Mini-agent #${run.id} ${run.job.name}: ${run.job.state}. Details are in the conversation.`, "warning");
    refresh();
  }
  function launch(run: Run, prompt: string): void {
    run.job.state = "starting";
    run.job.activity = "Preparing";
    run.job.output = "";
    run.started = Date.now();
    run.ended = undefined;
    run.settled = false;
    run.reportPath = undefined;
    persist(run);
    run.done = execute(run, prompt).catch((error) => {
      run.job.state = "failed";
      run.job.activity = progressText(String(error));
      if (!shuttingDown) uiContext?.ui.notify(`Mini-agent #${run.id}: ${String(error)}`, "error");
      writeFailureReport(run, error);
      markSettled(run);
    }).finally(refresh);
    refresh();
  }

  /**
   * Purpose-based pick from models.ts. Any failure or no fitting model returns
   * undefined, and the caller uses the parent model. Starting an agent never
   * fails because of routing.
   */
  function routeByPurpose(purpose: string, available: Model<Api>[], parent: Model<Api> | undefined, conversation: string | undefined, forceTier?: Tier):
    { model: Model<Api>; tier: Tier; thinking: ThinkingLevel } | undefined {
    try {
      const settings = readSettings(configPath);
      if (!settings.routing) return undefined;
      const route = pickModel({
        purpose, models: available as ModelInfo[], parent: parent as ModelInfo | undefined,
        contextTokens: Math.ceil((purpose.length + (conversation?.length ?? 0)) / 4), settings, forceTier,
      });
      const model = route && available.find((candidate) => candidate.provider === route.model.provider && candidate.id === route.model.id);
      return route && model ? { model, tier: route.tier, thinking: route.thinking } : undefined;
    } catch {
      return undefined;
    }
  }

  interface StartOptions extends AgentOptions {
    name: string; purpose: string; model?: string; thinking?: unknown;
    /** `none`, `project` or `conversation`. */
    context?: unknown;
    /** Skill names the child is told about; `*` for all. */
    skills?: string[];
  }
  /** A start that passed every check. Nothing has been registered yet. */
  interface Prepared {
    name: string; purpose: string; cwd: string; model: Model<Api>; tier?: Tier; thinking: ThinkingLevel; pinnedThinking?: ThinkingLevel;
    options: AgentOptions; context: ContextLevel; conversation?: string; skills: Skill[];
    parent?: ExtensionToolContext; manual: boolean; ctx: ExtensionContext;
  }
  /** Each distinct warning shows once per session, once a UI is bound. */
  const warned = new Set<string>();
  function warnOnce(message: string): void {
    if (warned.has(message) || !uiContext) return;
    warned.add(message);
    uiContext.ui.notify(`mini-agents: ${message}`, "warning");
  }
  const webInstalled = (): boolean => existsSync(join(getAgentDir(), "npm/node_modules/pi-web-access/dist/index.js"));
  /**
   * Every check a start needs, with no run created. Throws on the first problem, so a batch of
   * starts can validate all entries before any one of them is launched.
   */
  function prepare(params: StartOptions, ctx: ExtensionContext, parent?: ExtensionToolContext, manual = false): Prepared {
    if (shuttingDown) throw new Error("Session is closed.");
    const name = Array.from(progressText(params.name)).slice(0, 80).join("");
    const purpose = params.purpose.trim();
    if (!name || !purpose) throw new Error("An agent needs a name and purpose.");
    const readOnly = params.readOnly ?? true;
    const context = parseContext(params.context);
    const chosenSkills = selectSkills(skills, params.skills);
    if (!readOnly) {
      ensureWriterAvailable();
      if (!parent && !manual) throw new Error("Writable execution needs a checked parent tool context.");
      // Writers follow the project's rules, so they always start with at least the project context.
      if (context === "none") throw new Error("A writable agent needs context project or conversation.");
      // A bad tool name fails here, before anything launches. A manual start has no parent yet; it is checked at startup.
      const missing = parent && params.tools ? uncallableTools(parent, params.tools) : [];
      if (missing.length) throw new Error(`Tools not callable in the parent session: ${missing.join(", ")}`);
    } else if (params.tools) throw new Error("tools selects parent capabilities and requires readOnly: false.");
    if (params.web && !webInstalled()) {
      throw new Error("Research needs pi-web-access. Install with: pi install npm:pi-web-access");
    }
    if (params.thinking !== undefined && !(THINKING_LEVELS as readonly unknown[]).includes(params.thinking)) {
      throw new Error(`thinking must be one of ${THINKING_LEVELS.join(", ")}.`);
    }
    const available = ctx.modelRegistry.getAvailable();
    // Precedence: explicit model > saved default > purpose routing > parent model > first available.
    // A broken settings file must not stop agents: warn and ignore the saved model.
    let savedModel: string | undefined;
    try { savedModel = readDefaults(configPath).model; } catch (error) {
      warnOnce(`ignoring the saved model in ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const modelId = params.model || savedModel;
    const conversation = context === "conversation" ? conversationText(buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId()).messages) : undefined;
    const routed = modelId ? undefined : routeByPurpose(purpose, available, ctx.model, conversation);
    let model = modelId ? available.find((candidate) => `${candidate.provider}/${candidate.id}` === modelId) : routed?.model || ctx.model || available[0];
    // Sonnet 5.5 is never used, whichever way it was chosen.
    if (model && alwaysDenied(model)) {
      if (modelId) throw new Error(`${modelId} is blocked: Sonnet 5.5 is never used. Pick another model.`);
      model = available.find((candidate) => !alwaysDenied(candidate));
    }
    if (!model) throw new Error(`Model ${modelId || "default"} is unavailable. Use /mini-agents config model or specify an available model.`);
    const pinnedThinking = params.thinking as ThinkingLevel | undefined;
    // A chosen model skips routing. With routing on, its thinking level is the parent's, capped at the
    // level the purpose's tier would get, so a lookup under a high-thinking parent thinks less.
    const parentThinking: ThinkingLevel = ctx.thinkingLevel || "medium";
    const tierThinking = !routed && modelId ? purposeThinking(purpose) : undefined;
    const cappedThinking = tierThinking && THINKING_LEVELS.indexOf(tierThinking) < THINKING_LEVELS.indexOf(parentThinking) ? tierThinking : parentThinking;
    return {
      name, purpose, cwd: ctx.cwd, model, tier: routed?.tier, thinking: pinnedThinking || routed?.thinking || cappedThinking, pinnedThinking,
      options: { readOnly, web: !!params.web, pr: !!params.pr, tools: params.tools },
      context, conversation, skills: chosenSkills, parent, manual, ctx,
    };
  }
  /** The thinking level routing would give this purpose, or undefined with routing off. */
  function purposeThinking(purpose: string): ThinkingLevel | undefined {
    const settings = readSettings(configPath);
    return settings.routing ? settings.thinking[classify(purpose).tier] : undefined;
  }
  /** A new run directory under the agent directory. Callers create all of them before launching any run. */
  function makeRunDirectory(): string {
    mkdirSync(runsRoot, { recursive: true, mode: 0o700 });
    return mkdtempSync(join(runsRoot, "agent-"));
  }
  /** Child resources shared by new and restored runs. */
  function resourcesFor(run: Run, base: ChildResources): ChildResources {
    return {
      ...base, settings: pi.getSettings(), directory: run.directory, saveConversation: !!parentSession,
      onSessionFile: (path) => { run.resources.sessionFile = path; persist(run); },
      onQuestion: (question) => {
        if (shuttingDown) return;
        // A pending wait returns the question itself, so the chat gets only a pointer to it.
        const awaitedNow = run.awaiters > 0;
        const content = `Mini-agent #${run.id} ${run.job.name} ${awaitedNow ? "asks a question (see the wait result)" : `asks: ${question}`}\nReply with mini_agents message or /mini-agents reply ${run.id} <answer>.`;
        pi.sendMessage({ customType: "mini-agents-question", content, display: true, details: summary(run) }, { triggerTurn: false });
        // The UI notice is not model context, so it keeps the full question.
        uiContext?.ui.notify(progressText(`Mini-agent #${run.id} ${run.job.name} asks: ${question}`), "warning");
      },
    };
  }
  /** Registers and starts a prepared run. Synchronous up to the first await, so callers can launch several in a row. */
  function launchRun(plan: Prepared, fromModel: boolean, directory = makeRunDirectory()): Run {
    const { name, purpose, ctx, parent, manual, cwd } = plan;
    const run: Run = {
      id: nextId++, task: purpose, cwd, job: makeJob(name, purpose), model: plan.model, modelId: keyOf(plan.model),
      tier: plan.tier, thinking: plan.thinking, pinnedThinking: plan.pinnedThinking, fromModel, settled: false, awaiters: 0, messages: 0,
      contextLevel: plan.context, options: plan.options, resources: {}, skillNames: plan.skills.map((skill) => skill.name),
      context: ctx, directory, stats: emptyStats(), started: Date.now(), controller: new AbortController(),
    };
    run.resources = resourcesFor(run, { parent, skills: plan.skills, context: plan.context, conversation: plan.conversation,
      thinkingLevel: plan.thinking });
    // Reserve the writer slot before any asynchronous preparation.
    runs.set(run.id, run);
    bindUI(ctx);
    persist(run);
    run.done = (async () => {
      const workspace = workspaceContext(cwd);
      if (manual) {
        run.job.activity = "Waiting for main-session startup tool";
        refresh();
        try { run.resources.parent = await requestParent(run); }
        catch (error) {
          run.controller.abort(String(error));
          return execute(run, purpose);
        }
      }
      run.resources.workspace = await workspace;
      return execute(run, purpose);
    })().catch((error) => {
      run.job.state = "failed"; run.job.activity = progressText(String(error));
      if (!shuttingDown) ctx.ui.notify(run.job.activity, "error");
      writeFailureReport(run, error);
      markSettled(run);
    }).finally(refresh);
    return run;
  }
  /**
   * Brings back the saved runs of the main session after `/reload`, a resume or a restart. Finished
   * runs show their results; an interrupted one resumes its saved conversation on the next message.
   */
  function restore(ctx: ExtensionContext): void {
    // An unsaved main session (`--no-session`) leaves nothing behind: no records and no child conversations.
    if (!ctx.sessionManager.getSessionFile()) return;
    const session = ctx.sessionManager.getSessionId();
    const claim = claimRuns(runsRoot, session, ownerToken);
    if (!claim.owned) {
      ctx.ui.notify(`mini-agents: another Pi process (PID ${claim.pid}) owns this session's agents, so they are not restored here and new ones are not saved.`, "warning");
      return;
    }
    parentSession = session;
    const { records, maxId } = loadRecords(runsRoot, session);
    // Malformed records still reserve their IDs.
    nextId = Math.max(nextId, maxId + 1);
    for (const { directory, record } of records) {
      if (runs.has(record.id)) continue;
      try {
        const model = ctx.modelRegistry.getAvailable().find((candidate) => keyOf(candidate) === record.model)
          // A model no longer available still names the run; resuming it fails with a clear error.
          ?? ({ provider: record.model.split("/")[0], id: record.model.split("/").slice(1).join("/") } as Model<Api>);
        const job: Job = { ...makeJob(record.name, record.purpose), state: record.state, activity: record.activity, output: record.output,
          tokens: record.tokens, cost: record.cost, confidence: record.confidence };
        const run: Run = {
          id: record.id, task: record.purpose, cwd: record.cwd, job, model, modelId: record.model, tier: record.tier, thinking: record.thinking,
          pinnedThinking: record.pinnedThinking, fromModel: false, settled: true, awaiters: 0, messages: 0,
          contextLevel: record.context, options: record.options, resources: {}, skillNames: record.skills, directory, reportPath: record.reportPath,
          started: record.started, ended: record.ended ?? record.started, stats: record.stats, controller: new AbortController(),
          escalatedFrom: record.escalatedFrom, fallbackFrom: record.fallbackFrom,
        };
        // Skills are resolved when the run resumes, once the session's skills are known.
        run.resources = resourcesFor(run, { context: record.context, thinkingLevel: record.thinking, sessionFile: record.sessionFile,
          prSnapshot: record.prSnapshot && existsSync(record.prSnapshot.diffPath) ? record.prSnapshot : undefined });
        runs.set(run.id, run);
        // A run that was live when the session closed is saved as interrupted from now on.
        if (record.state === "interrupted") persist(run);
      } catch (error) {
        ctx.ui.notify(`mini-agents: could not restore #${record.id}: ${progressText(String(error))}`, "warning");
      }
    }
    pruneRuns(runs);
    const interrupted = [...runs.values()].filter((run) => run.job.state === "interrupted");
    if (interrupted.length) {
      ctx.ui.notify(`${interrupted.length} mini-agent${interrupted.length > 1 ? "s were" : " was"} interrupted by the restart (${interrupted.map((run) => `#${run.id}`).join(", ")}). Open ctrl+\\ and press m to resume one.`, "info");
    }
  }
  /** Command and dashboard starts: one checked launch. */
  function start(params: StartOptions, ctx: ExtensionContext, parent?: ExtensionToolContext, manual = false): Run {
    return launchRun(prepare(params, ctx, parent, manual), false);
  }
  function requestParent(run: Run): Promise<ExtensionToolContext> {
    return new Promise((resolve, reject) => {
      const token = randomUUID();
      const cleanup = (): void => {
        clearTimeout(timer);
        pendingStarts.delete(token);
        run.controller.signal.removeEventListener("abort", cancelled);
      };
      const cancelled = (): void => { cleanup(); reject(new Error(String(run.controller.signal.reason))); };
      const timer = setTimeout(() => run.controller.abort("Mini-agent startup expired. Retry /mini-agents."), START_LIMIT_MS);
      run.controller.signal.addEventListener("abort", cancelled, { once: true });
      pendingStarts.set(token, (parent) => {
        cleanup();
        if (parent.cwd !== run.cwd) reject(new Error("Parent executor left the launch directory. Retry from the intended path."));
        else resolve(parent);
      });
      try { pi.sendUserMessage(`Start my stored mini-agent by calling mini_agents with action "start" and with token ${JSON.stringify(token)}. Do not perform the task in this session.`, { deliverAs: "followUp", expandPromptTemplates: false }); }
      catch (error) { cleanup(); reject(error); }
    });
  }
  /** Cancel a live run, which ends as cancelled. A finished run keeps its final state and only closes its session. */
  function stop(run: Run): void {
    run.controller.abort("Cancelled by user");
    if (!active(run)) { run.job.session?.dispose(); run.job.session = undefined; }
    refresh();
  }
  /** Throws when the agent cannot take a message. Runs before any input prompt opens. */
  function ensureMessageable(run: Run): void {
    if (run.job.state === "interrupted") {
      if (run.options.pr && !run.resources.prSnapshot) throw new Error("This agent's saved PR snapshot is gone, so it can't resume on the same revision. Start a fresh review.");
    } else if (run.controller.signal.aborted || ["failed", "cancelled"].includes(run.job.state)) throw new Error("This agent is closed. Start a new agent.");
    if (!active(run) && run.options.readOnly === false) ensureWriterAvailable(run);
  }
  function message(run: Run, text: string, ctx?: ExtensionContext): void {
    if (!text.trim()) throw new Error("A message cannot be blank.");
    ensureMessageable(run);
    if (run.job.state === "interrupted") {
      // A restored run takes the current session's context; a writer needs the tool call's checked executor.
      run.context = ctx ?? uiContext;
      if (run.options.readOnly === false) {
        const parent = ctx && "executeTool" in ctx ? ctx as ExtensionToolContext : undefined;
        if (!parent) throw new Error("Resume a writable agent with the mini_agents message action.");
        run.resources.parent = parent;
      }
      const found = skills.filter((skill) => run.skillNames.includes(skill.name));
      const missing = run.skillNames.filter((name) => !found.some((skill) => skill.name === name));
      if (missing.length) addLog(run.job, `skills no longer available: ${missing.join(", ")}`);
      run.resources.skills = found;
      run.controller = new AbortController();
      run.job.state = "done";
      // Closed before its first model request: nothing to resume, so it starts over from its purpose.
      if (!run.resources.sessionFile || !existsSync(run.resources.sessionFile)) {
        run.resources.sessionFile = undefined;
        addLog(run.job, `← ${progressText(text)}`);
        launch(run, `${run.task}\n\nAdded when resuming: ${text}`);
        refresh();
        return;
      }
    }
    run.messages++;
    addLog(run.job, `← ${progressText(text)}`);
    if (run.job.question) run.job.question.answer(text);
    else if (active(run)) run.job.inbox.push(text);
    else launch(run, text);
    refresh();
  }

  // Results and questions render as cards; their text, which the model reads, is unchanged.
  pi.registerMessageRenderer<{ state?: string }>("mini-agents-results", (message, options, theme) => {
    const state = message.details?.state;
    const color = state === "done" ? "success" : state === "cancelled" ? "muted" : "error";
    return messageCard(contentText(message.content), color, options.expanded, options.keyHint("app.tools.expand", "to expand"), options.outputPad, theme);
  });
  pi.registerMessageRenderer("mini-agents-question", (message, options, theme) =>
    messageCard(contentText(message.content), "warning", options.expanded, options.keyHint("app.tools.expand", "to expand"), options.outputPad, theme));

  pi.on("before_agent_start", (event) => { skills = event.systemPromptOptions.skills || []; });
  pi.on("session_start", (_event, ctx) => {
    try { restore(ctx); } catch (error) { ctx.ui.notify(`mini-agents: could not restore saved runs: ${progressText(String(error))}`, "warning"); }
    if (ctx.mode === "tui") bindUI(ctx);
  });
  pi.on("session_shutdown", async () => {
    shuttingDown = true;
    clearInterval(clock);
    clearTimeout(drawTimer);
    uiContext?.ui.setWidget("mini-agents", undefined);
    uiContext?.ui.setWidget("mini-agents-peek", undefined);
    // Live runs stop with the session but are saved as interrupted, so the next session can resume them.
    const live = [...runs.values()].filter(active);
    for (const run of runs.values()) { run.controller.abort("Session closed"); run.job.session?.dispose(); }
    await Promise.allSettled([...runs.values()].map((run) => run.done));
    for (const run of live) {
      if (run.job.state !== "cancelled") continue;
      run.job.state = "interrupted";
      run.job.activity = "Interrupted when the session closed · send a message to resume";
      persist(run);
    }
    if (parentSession) releaseRuns(runsRoot, parentSession, ownerToken);
    pendingStarts.clear();
    runs.clear();
    checkWaiters();
    uiContext = undefined;
  });

  /**
   * Resolves when every listed run has settled (with `any`, when the first has), when one has a
   * question no wait has returned yet, or when the timeout passes. Unknown IDs count as settled.
   * `progress` gets a short line on each state change. Rejects when the tool call is aborted, and the
   * agents keep running. Every path clears its timer, abort listener, waiter entry and awaiter counts.
   */
  function waitRuns(ids: number[], timeoutMs: number, signal?: AbortSignal, progress?: (line: string) => void, any = false):
    Promise<"done" | "question" | "timeout"> {
    return new Promise((resolve, reject) => {
      const listed = ids.map((id) => runs.get(id));
      const awaited = listed.filter((run): run is Run => run !== undefined);
      let released = false;
      let lastLine = "";
      const release = (): void => {
        if (released) return;
        released = true;
        for (const run of awaited) run.awaiters--;
      };
      const check = (): void => {
        const fresh = listed.filter((run): run is Run => !!run?.job.question && !reported.has(run.job.question));
        if (fresh.length) {
          for (const run of fresh) reported.add(run.job.question!);
          finish("question");
          return;
        }
        if (any ? listed.some((run) => !run || run.settled) : listed.every((run) => !run || run.settled)) { finish("done"); return; }
        const line = `Waiting · ${awaited.map((run) => `#${run.id} ${run.job.state}`).join(" · ")}`;
        if (line !== lastLine) { lastLine = line; progress?.(line); }
      };
      const timer = setTimeout(() => finish("timeout"), timeoutMs);
      const cleanup = (): void => {
        clearTimeout(timer);
        waiters.delete(check);
        signal?.removeEventListener("abort", aborted);
        release();
      };
      const finish = (outcome: "done" | "question" | "timeout"): void => { cleanup(); resolve(outcome); };
      const aborted = (): void => {
        cleanup();
        reject(new Error("Wait cancelled. The agents keep running; call wait again or status."));
      };
      for (const run of awaited) run.awaiters++;
      waiters.add(check);
      signal?.addEventListener("abort", aborted, { once: true });
      check();
    });
  }

  const thinkingSchema = Type.Optional(StringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const, { description: "start: thinking level; default is the routed tier's level, else the parent's" }));
  const contextFields = {
    context: Type.Optional(StringEnum(["none", "project", "conversation"] as const, { description: "start: what it starts with besides the task: none, project (default; AGENTS.md and named skills) or conversation (plus your recent conversation)" })),
    skills: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "start: skill names the agent may use, or [\"*\"] for all. Default none." })),
  };
  pi.registerTool({
    name: START_TOOL, label: "Mini-agents", exposure: "model-only",
    description: `Background mini-agents for side research, reviews and broad searches, which keeps your own context small. With context none an agent starts with nothing from this session, for an independent view. To run several at once, start them in one call with agents:[{name,purpose}, ...] (max 6), then call wait with their ids instead of polling status. wait returns each agent's state, confidence and a short answer once all are finished (with until:"any", as soon as one is, so you can act on early results and wait again for the rest), one asks a question (once per question), or timeoutSeconds (default 300, max 1800) passes; the full reports are in the paths it returns. An unknown ID is reported as state unknown. A wait with no running agents of yours returns outcome none. start also accepts a single name and purpose, with optional readOnly (default true), web, pr, tools, model, thinking, context and skills. A failed model is retried once on another provider when the error says the model or provider cannot serve it. list, status, message and stop manage agents; runs are saved, so after a restart list shows them and a message resumes an interrupted one. A pending question needs a message reply with its agent ID. At most one writable agent runs at a time. Only use token when supplied by /mini-agents for manual startup.`,
    parameters: Type.Object({
      action: StringEnum(["start", "wait", "list", "status", "message", "stop"] as const),
      id: Type.Optional(Type.Integer({ minimum: 1 })),
      ids: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { maxItems: MAX_BATCH, description: "wait: agent IDs. Default: agents this model started that are still running." })),
      timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: WAIT_MAX_SECONDS, description: "wait: give up after this many seconds" })),
      until: Type.Optional(StringEnum(["all", "any"] as const, { description: "wait: return when all listed agents finish (default) or as soon as any one does" })),
      agents: Type.Optional(Type.Array(Type.Object({
        name: Type.String({ minLength: 1, maxLength: 80 }), purpose: Type.String({ minLength: 1 }),
        readOnly: Type.Optional(Type.Boolean()), web: Type.Optional(Type.Boolean()), pr: Type.Optional(Type.Boolean()),
        tools: Type.Optional(Type.Array(Type.String())), model: Type.Optional(Type.String()), thinking: thinkingSchema,
        ...contextFields,
      }), { minItems: 1, maxItems: MAX_BATCH, description: "start: several agents at once, all validated before any starts" })),
      name: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
      purpose: Type.Optional(Type.String({ minLength: 1 })),
      message: Type.Optional(Type.String({ minLength: 1 })),
      readOnly: Type.Optional(Type.Boolean()), web: Type.Optional(Type.Boolean()), pr: Type.Optional(Type.Boolean()),
      tools: Type.Optional(Type.Array(Type.String())), model: Type.Optional(Type.String()), thinking: thinkingSchema,
      ...contextFields,
      token: Type.Optional(Type.String()),
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      signal?.throwIfAborted();
      if (shuttingDown) throw new Error("Session is closed.");
      bindUI(ctx);
      let result: unknown;
      if (params.token) {
        const pending = pendingStarts.get(params.token);
        if (params.action !== "start" || !pending) throw new Error("No authorized mini-agent startup is pending for this token.");
        pendingStarts.delete(params.token); pending(ctx);
        result = { started: true };
      } else if (params.action === "start") {
        if (params.agents) {
          if (params.name || params.purpose) throw new Error("Use name and purpose for one agent, or agents for several, not both.");
          if (params.agents.length > MAX_BATCH) throw new Error(`Start at most ${MAX_BATCH} agents per call.`);
          // Validate every entry before launching any, so one bad entry starts nothing.
          const plans = params.agents.map((agent) => prepare(agent, ctx, ctx));
          if (plans.filter((plan) => plan.options.readOnly === false).length > 1) throw new Error("Only one writable agent can start per call.");
          // Every directory exists before the first launch, so a failure here starts nothing.
          const directories = plans.map(() => makeRunDirectory());
          result = plans.map((plan, index) => summary(launchRun(plan, true, directories[index])));
        } else {
          if (!params.name || !params.purpose) throw new Error("start requires name and purpose, or agents.");
          result = summary(launchRun(prepare({ ...params, name: params.name, purpose: params.purpose }, ctx, ctx), true));
        }
      } else if (params.action === "wait") {
        const ids = params.ids?.length ? [...new Set(params.ids)]
          : [...runs.values()].filter((run) => run.fromModel && !run.settled).map((run) => run.id);
        if (!ids.length) result = { outcome: "none", agents: [] };
        else {
          const seconds = Math.min(params.timeoutSeconds ?? WAIT_DEFAULT_SECONDS, WAIT_MAX_SECONDS);
          const progress = (line: string): void => { onUpdate?.({ content: [{ type: "text", text: line }], details: undefined }); };
          const outcome = await waitRuns(ids, seconds * 1000, signal, progress, params.until === "any");
          // Unknown or pruned IDs are reported per agent instead of failing the whole wait.
          result = { outcome, agents: ids.map((id) => { const run = runs.get(id); return run ? briefView(run) : { id, state: "unknown" }; }) };
        }
      } else if (params.action === "list") result = [...runs.values()].map(summary);
      else {
        const run = find(params.id);
        if (params.action === "stop") stop(run);
        if (params.action === "message") message(run, params.message || "", ctx);
        result = { ...summary(run), summary: answerOf(run), log: jobLog(run.job).slice(-12).map(progressText) };
      }
      // Compact JSON: the parent reads this as context, so no indentation.
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  });

  async function choose(ctx: ExtensionCommandContext, id?: string, waiting = false): Promise<Run | undefined> {
    if (id) return find(Number(id.replace(/^#/, "")));
    const candidates = [...runs.values()].filter((run) => !waiting || run.job.question);
    if (!candidates.length) { ctx.ui.notify("No matching mini-agents.", "info"); return; }
    const labels = candidates.map((run) => `#${run.id} ${run.job.name} · ${run.job.state} · ${truncateToWidth(progressText(run.task), 60)}`);
    const selection = await ctx.ui.select("Choose mini-agent", labels);
    return candidates[labels.indexOf(selection || "")];
  }
  /** Overlay dashboard. Each key resolves to one action; the action runs, then the dashboard reopens on the same agent. */
  async function openDashboard(ctx: ExtensionContext, selected?: number): Promise<void> {
    let current = selected;
    for (;;) {
      const action = await ctx.ui.custom<DashboardAction | undefined>((tui, theme, _keys, done) => createDashboard({
        tui, theme, selected: current, rows: dashboardRows, detail: dashboardDetail, done,
      }), overlayOptions);
      if (!action) return;
      try {
        if (action.kind === "stopAll") {
          const live = [...runs.values()].filter(active);
          if (!live.length) { ctx.ui.notify("No active mini-agents.", "info"); continue; }
          if (await ctx.ui.confirm("Stop active mini-agents?", `Stops ${live.length} running. Cancellation does not undo edits.`)) for (const run of live) stop(run);
          continue;
        }
        current = action.id;
        const run = find(action.id);
        if (action.kind === "stop") stop(run);
        else if (action.kind === "log") {
          await ctx.ui.custom<void>((tui, theme, _keys, done) => createPeekView(() => `#${run.id} ${run.job.name} · ${run.job.activity}`, run.job, tui, theme, done), overlayOptions);
        } else {
          if (action.kind === "reply" && !run.job.question) throw new Error("No question is waiting for this agent.");
          ensureMessageable(run);
          const text = await ctx.ui.input(`${action.kind === "reply" ? "Reply to" : "Message"} #${run.id} ${run.job.name}`, run.job.question?.text);
          if (text?.trim()) message(run, text, ctx);
        }
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    }
  }

  const help = [
    "/mini-agents                 dashboard of all agents (also Ctrl+\\): ↑↓ select · Enter log · m message · r reply · s stop · x stop active",
    "/mini-agents [--context none|project|conversation] [--skills a,b] [--write] [--web] [--pr] <name>: <purpose>",
    "/mini-agents list | help",
    "/mini-agents config          settings panel: model, routing, budget, free models, thinking, blocked models (each change saved at once)",
    "/mini-agents config model <provider/id|auto> | routing on|off | budget <frugal|balanced|max> | free on|off",
    "/mini-agents config thinking <fast|default|strong> <level> | deny [add|remove|clear] <globs>",
    "/mini-agents peek [id] | peek log [id] | peek close",
    "/mini-agents message <id> <text> | reply <id> <answer>",
    "/mini-agents stop [id|all]",
    "Outside the terminal UI, bare config prints the settings and the tier preview.",
    "Read-only by default. --write uses the parent's checked tools in the shared checkout.",
    "Messages queue after current work, answer pending questions, or resume a completed or interrupted conversation.",
  ];

  // Ctrl+\ is free in Pi's defaults (docs/keybindings.md) and every terminal sends it (0x1c)
  // without extra settings, unlike Alt/Option on macOS. Rebind with the keybindings file if needed.
  pi.registerShortcut("ctrl+\\", {
    description: "Open the mini-agents dashboard",
    handler: async (ctx) => {
      if (ctx.mode !== "tui") return;
      bindUI(ctx);
      await openDashboard(ctx);
    },
  });

  pi.registerCommand("mini-agents", {
    description: "Named background agents: dashboard (no args), start, list, peek, message, reply, stop, config, help",
    getArgumentCompletions(prefix) {
      // `config ...` completes its own words: the typed prefix is replaced by the full choice.
      const words = prefix.split(/\s+/);
      if (words[0] === "config" && words.length > 1) {
        const typed = words.at(-1) ?? "";
        const items = configOptions(words.slice(1, -1)).filter((value) => value.startsWith(typed))
          .map((value) => ({ value: [...words.slice(0, -1), value].join(" "), label: value }));
        return items.length ? items : null;
      }
      if (/\s/.test(prefix)) return null;
      const items = ["list", "config", "peek", "message", "reply", "stop", "help", "--context", "--skills", "--write", "--web", "--pr"]
        .filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value }));
      return items.length ? items : null;
    },
    async handler(args, ctx) {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      // Config works in every mode: bare opens the panel in the TUI and prints otherwise.
      if (parts[0] === "config") {
        try { await configCommand(ctx, args.trim().slice("config".length).trim()); } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
        return;
      }
      if (ctx.mode !== "tui") { ctx.ui.notify("/mini-agents requires Pi's terminal UI. Use the mini_agents tool in other modes.", "error"); return; }
      bindUI(ctx);
      skills = ctx.getSystemPromptOptions().skills || [];
      try {
        if (!args.trim()) { await openDashboard(ctx); return; }
        const [command, ...rest] = args.trim().split(/\s+/);
        if (command === "help") { ctx.ui.notify(help.join("\n"), "info"); return; }
        if (command === "list") { ctx.ui.notify([...runs.values()].map((run) => `#${run.id} ${run.job.name} · ${run.job.state} · ${run.task}${run.job.question ? ` · Question: ${run.job.question.text}` : ""}`).join("\n") || "No mini-agents yet.", "info"); return; }
        if (command === "peek" && rest[0] === "close") { peekTarget = undefined; refresh(); return; }
        if (["peek", "stop", "message", "reply"].includes(command)) {
          if (command === "stop" && rest[0] === "all") { for (const run of runs.values()) stop(run); return; }
          const fullLog = command === "peek" && rest[0] === "log";
          const run = await choose(ctx, rest[fullLog ? 1 : 0], command === "reply");
          if (!run) return;
          if (command === "stop") { stop(run); return; }
          if (command === "message" || command === "reply") {
            if (command === "reply" && !run.job.question) throw new Error("No question is waiting for this agent.");
            const text = rest.slice(1).join(" ") || await ctx.ui.input(`Message #${run.id} ${run.job.name}`, run.job.question?.text);
            if (text?.trim()) message(run, text, ctx);
            return;
          }
          if (fullLog) await ctx.ui.custom<void>((tui, theme, _keys, done) => createPeekView(() => `#${run.id} ${run.job.name} · ${run.job.activity}`, run.job, tui, theme, done), overlayOptions);
          else { peekTarget = run; refresh(); }
          return;
        }
        const params = parseStartCommand(args);
        if (params.readOnly !== false) { await start(params, ctx); return; }
        ensureWriterAvailable();
        if (!pi.getActiveTools().includes(START_TOOL)) throw new Error(`Enable ${START_TOOL} before starting a writable agent.`);
        if (!await ctx.ui.confirm("Start writable mini-agent?", "It uses this session's checked tools in your current checkout. Avoid editing the same files.")) return;
        await start(params, ctx, undefined, true);
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    },
  });
}
