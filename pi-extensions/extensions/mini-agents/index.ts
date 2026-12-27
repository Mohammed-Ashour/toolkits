/**
 * mini-agents: named background agents inside the main Pi session. This file owns the run lifecycle
 * and wires it to Pi's widget and session events. tool.ts and commands.ts are the two ways to act on
 * runs; child.ts runs one child, store.ts saves runs, text.ts and ui.ts render them, and config.ts owns
 * the settings.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  buildSessionContext, getAgentDir, ModelRuntime,
  type ExtensionAPI, type ExtensionContext, type ExtensionToolContext, type Skill,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import { emptyStats, isProviderFailure, runJob, runLimitMs, statsLine, uncallableTools, workspaceContext, type ChildResources } from "./child.ts";
import { createConfig } from "./config.ts";
import { readGithubPr } from "./github.ts";
import { alwaysDenied, classify, keyOf, nextTier, pickModel, THINKING_LEVELS, type ModelInfo, type Tier } from "./models.ts";
import { parseContext, selectSkills } from "./context.ts";
import { readDefaults, readKeepDays, readSettings } from "./settings.ts";
import { claimRuns, loadRecords, pruneRunFolders, releaseRuns, saveRecord } from "./store.ts";
import {
  addLog, boundedSummary, completionLine, contentText, conversationText, formatReport, ICON, isLive, jobLog, makeJob, NO_OUTPUT,
  parseConfidence, progressText, pruneRuns, widgetCap, widgetLines,
  type AgentView, type Job, type ThinkingLevel,
} from "./text.ts";
import { messageCard, type AgentDetail } from "./ui.ts";
import { agentView, RETRY_RESERVE_MS, START_LIMIT_MS, UI_INTERVAL_MS, type Manager, type Prepared, type Run, type StartOptions } from "./run.ts";
import { registerAgentTool } from "./tool.ts";
import { registerCommands } from "./commands.ts";
import { applyWorktree, checkoutRoot, commitWorktree, createWorktree, discardWorktree, hasUnappliedWork, worktreeCwd, type Worktree } from "./worktree.ts";

export * from "./child.ts";
export { parseStartCommand, type StartCommand } from "./commands.ts";
export * from "./context.ts";
export * from "./settings.ts";
export * from "./store.ts";
export * from "./text.ts";
export * from "./ui.ts";
export * from "./worktree.ts";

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
        skills: run.skillNames, options: run.options, prSnapshot: run.resources.prSnapshot, worktree: run.resources.worktree, state: run.job.state,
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
    question: run.job.question?.text, reportPath: run.reportPath, worktree: run.resources.worktree,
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
    return { purpose: run.task, context: run.contextLevel, skills: run.skillNames, stats: statsLine(run.stats), recent, worktree: run.resources.worktree?.branch };
  }
  /** Only shared-checkout writers hold the single writer slot; worktree writers run side by side. */
  function ensureWriterAvailable(except?: Run): void {
    if ([...runs.values()].some((run) => run !== except && run.options.readOnly === false && run.options.isolation !== "worktree" && active(run))) {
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
    const worktree = run.resources.worktree && await commitRun(run, run.resources.worktree);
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
      ...(worktree ? [`${worktree.line} · untracked files were not carried`] : []),
    ]) + (worktree?.stat ? `\n\n\`\`\`text\n${worktree.stat}\n\`\`\`` : "");
    writeFileSync(join(run.directory, "agent.log"), `${jobLog(run.job).join("\n")}\n`, { mode: 0o600 });
    writeFileSync(reportPath, report, { mode: 0o600 });
    run.reportPath = reportPath;
    // Read before markSettled, which resolves waits and clears their awaiter count.
    awaited = run.awaiters > 0;
    markSettled(run);
    if (shuttingDown) return;
    const header = completionLine(agentView(run, run.ended))
      + (worktree ? `\n\nWorktree: ${worktree.line}${worktree.stat ? ` · ${worktree.stat.split("\n").at(-1)!.trim()}` : ""}` : "");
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
  /** Commits a settled worktree run to its branch. A Git failure is reported in the result, never thrown. */
  async function commitRun(run: Run, worktree: Worktree): Promise<{ line: string; stat: string }> {
    const where = `branch \`${worktree.branch}\` · worktree \`${worktree.path}\``;
    try {
      const { commit, stat } = await commitWorktree(worktree, `mini-agent #${run.id}: ${run.job.name}`);
      return { line: `${where} · ${commit ? `committed ${commit}` : "no changes"}`, stat };
    } catch (error) {
      return { line: `${where} · commit failed: ${progressText(String(error))}`, stat: "" };
    }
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
    const isolation = params.isolation ?? "shared";
    if (isolation !== "shared" && isolation !== "worktree") throw new Error('isolation must be "shared" or "worktree".');
    if (isolation === "worktree") {
      if (readOnly) throw new Error('isolation "worktree" is for writable agents. Add readOnly: false.');
      checkoutRoot(ctx.cwd);
    }
    const context = parseContext(params.context);
    const chosenSkills = selectSkills(skills, params.skills);
    if (!readOnly) {
      if (isolation === "shared") ensureWriterAvailable();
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
      options: { readOnly, web: !!params.web, pr: !!params.pr, tools: params.tools, ...(isolation === "worktree" ? { isolation } : {}) },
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
      if (plan.options.isolation === "worktree") {
        run.job.activity = "Creating worktree";
        refresh();
        run.resources.worktree = await createWorktree(cwd, directory, run.id, name);
        persist(run);
      }
      const workspace = workspaceContext(run.resources.worktree ? worktreeCwd(run.resources.worktree, cwd) : cwd);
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
    // Old finished runs are cleared once per Pi process, before this session's runs load.
    const cleaned = globalThis as { miniAgentsPruned?: boolean };
    if (!cleaned.miniAgentsPruned) {
      cleaned.miniAgentsPruned = true;
      pruneRunFolders(runsRoot, readKeepDays(configPath));
    }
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
          prSnapshot: record.prSnapshot && existsSync(record.prSnapshot.diffPath) ? record.prSnapshot : undefined, worktree: record.worktree });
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
    // Finished but not yet settled: its report or worktree commit is still being written.
    if (!active(run) && !run.settled) throw new Error(`Mini-agent #${run.id} is still finishing. Message it again in a moment.`);
    if (run.managing) throw new Error(`Mini-agent #${run.id}'s worktree is being ${run.managing === "apply" ? "applied" : "discarded"}. Message it again when that is done.`);
    if (active(run) || run.options.readOnly !== false) return;
    if (run.options.isolation !== "worktree") ensureWriterAvailable(run);
    else if (!run.resources.worktree || !existsSync(run.resources.worktree.path)) throw new Error("This agent's worktree is gone. Start a new agent.");
  }
  /** The worktree of a settled run, for apply and discard. */
  function settledWorktree(run: Run): Worktree {
    if (!run.settled || active(run)) throw new Error(`Mini-agent #${run.id} is still running. Wait for it or stop it first.`);
    const worktree = run.resources.worktree;
    if (worktree) return worktree;
    throw new Error(run.options.isolation === "worktree" ? `Mini-agent #${run.id}'s worktree was discarded.` : `Mini-agent #${run.id} has no worktree. Only writers started with isolation "worktree" have one.`);
  }
  /**
   * Commits a settled run's pending work (left by a failed finish commit or a crash), then brings its branch's
   * work since the last apply into the checkout, and remembers what was applied.
   */
  async function apply(run: Run): Promise<{ files: string[]; conflicts: string[] }> {
    const worktree = managed(run, "apply");
    try {
      // A worktree folder that is gone still leaves its branch's committed work to apply.
      if (existsSync(worktree.path)) await commitWorktree(worktree, `mini-agent #${run.id}: ${run.job.name}`);
      const { files, conflicts, applied } = await applyWorktree(worktree);
      worktree.applied = applied;
      persist(run);
      return { files, conflicts };
    } finally {
      run.managing = undefined;
      refresh();
    }
  }
  /** Claims a settled run's worktree for one apply or discard at a time; messages wait until it is released. */
  function managed(run: Run, kind: "apply" | "discard"): Worktree {
    const worktree = settledWorktree(run);
    if (run.managing) throw new Error(`Mini-agent #${run.id}'s worktree is already being ${run.managing === "apply" ? "applied" : "discarded"}.`);
    run.managing = kind;
    return worktree;
  }
  /** True when a settled run's worktree holds work that apply has not brought over yet. */
  const unapplied = (run: Run): Promise<boolean> => run.resources.worktree ? hasUnappliedWork(run.resources.worktree) : Promise.resolve(false);
  /** Removes a settled run's worktree, and its branch while Git still has it there. Messages wait until it is done. */
  async function discard(run: Run): Promise<{ branchDeleted: boolean }> {
    const worktree = managed(run, "discard");
    try {
      const outcome = await discardWorktree(worktree);
      run.resources.worktree = undefined;
      persist(run);
      return outcome;
    } finally {
      run.managing = undefined;
      refresh();
    }
  }
  function message(run: Run, text: string, ctx?: ExtensionContext): void {
    if (!text.trim()) throw new Error("A message cannot be blank.");
    ensureMessageable(run);
    // A restored run takes the current session's context, and a restored writer the tool call's checked
    // executor, whether it was interrupted or had finished.
    if (!run.context && !active(run)) {
      if (run.options.readOnly === false) {
        const parent = ctx && "executeTool" in ctx ? ctx as ExtensionToolContext : undefined;
        if (!parent) throw new Error("Resume a writable agent with the mini_agents message action.");
        run.resources.parent = parent;
      }
      run.context = ctx ?? uiContext;
    }
    if (run.job.state === "interrupted") {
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

  const manager: Manager = {
    runs, pendingStarts, isClosed: () => shuttingDown, bindUI, active, prepare, makeRunDirectory, launchRun, start, find, stop, message,
    ensureMessageable, ensureWriterAvailable, apply, discard, unapplied, summary, briefView, answerOf, waitRuns, dashboardRows, dashboardDetail,
    setSkills: (list) => { skills = list; },
    setPeek: (run) => { peekTarget = run; refresh(); },
  };
  registerAgentTool(pi, manager);

  registerCommands(pi, manager, configCommand);
}
