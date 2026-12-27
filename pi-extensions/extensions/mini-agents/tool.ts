/** The model-only `mini_agents` tool: start, wait, list, status, message, stop, apply and discard. */
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { START_TOOL } from "./child.ts";
import { MAX_BATCH, WAIT_DEFAULT_SECONDS, WAIT_MAX_SECONDS, type Manager } from "./run.ts";
import { jobLog, progressText } from "./text.ts";

export function registerAgentTool(pi: ExtensionAPI, m: Manager): void {
  const thinkingSchema = Type.Optional(StringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const, { description: "start: thinking level; default is the routed tier's level, else the parent's" }));
  const contextFields = {
    context: Type.Optional(StringEnum(["none", "project", "conversation"] as const, { description: "start: what it starts with besides the task: none, project (default; AGENTS.md and named skills) or conversation (plus your recent conversation)" })),
    skills: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "start: skill names the agent may use, or [\"*\"] for all. Default none." })),
    isolation: Type.Optional(StringEnum(["shared", "worktree"] as const, { description: "start, writers only: shared (default) edits your checkout; worktree works in its own Git worktree and branch, so several can run at once" })),
  };
  pi.registerTool({
    name: START_TOOL, label: "Mini-agents", exposure: "model-only",
    description: `Background mini-agents for side research, reviews and broad searches, which keeps your own context small. With context none an agent starts with nothing from this session, for an independent view. To run several at once, start them in one call with agents:[{name,purpose}, ...] (max 6), then call wait with their ids instead of polling status. wait returns each agent's state, confidence and a short answer once all are finished (with until:"any", as soon as one is, so you can act on early results and wait again for the rest), one asks a question (once per question), or timeoutSeconds (default 300, max 1800) passes; the full reports are in the paths it returns. An unknown ID is reported as state unknown. A wait with no running agents of yours returns outcome none. start also accepts a single name and purpose, with optional readOnly (default true), web, pr, tools, model, thinking, context and skills. A failed model is retried once on another provider when the error says the model or provider cannot serve it. list, status, message and stop manage agents; runs are saved, so after a restart list shows them and a message resumes an interrupted one. A pending question needs a message reply with its agent ID. At most one writable agent edits your checkout at a time; writers started with isolation "worktree" each get their own Git worktree and branch and can run in parallel. When one finishes, its work is committed to its branch: apply merges it into your checkout uncommitted (with --3way, reporting conflicts), discard removes the worktree and branch. A message to a finished one continues in the same worktree. Only use token when supplied by /mini-agents for manual startup.`,
    parameters: Type.Object({
      action: StringEnum(["start", "wait", "list", "status", "message", "stop", "apply", "discard"] as const),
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
      if (m.isClosed()) throw new Error("Session is closed.");
      m.bindUI(ctx);
      let result: unknown;
      if (params.token) {
        const pending = m.pendingStarts.get(params.token);
        if (params.action !== "start" || !pending) throw new Error("No authorized mini-agent startup is pending for this token.");
        m.pendingStarts.delete(params.token); pending(ctx);
        result = { started: true };
      } else if (params.action === "start") {
        if (params.agents) {
          if (params.name || params.purpose) throw new Error("Use name and purpose for one agent, or agents for several, not both.");
          if (params.agents.length > MAX_BATCH) throw new Error(`Start at most ${MAX_BATCH} agents per call.`);
          // Validate every entry before launching any, so one bad entry starts nothing.
          const plans = params.agents.map((agent) => m.prepare(agent, ctx, ctx));
          if (plans.filter((plan) => plan.options.readOnly === false && plan.options.isolation !== "worktree").length > 1) {
            throw new Error("Only one writable agent without isolation \"worktree\" can start per call.");
          }
          // Every directory exists before the first launch, so a failure here starts nothing.
          const directories = plans.map(() => m.makeRunDirectory());
          result = plans.map((plan, index) => m.summary(m.launchRun(plan, true, directories[index])));
        } else {
          if (!params.name || !params.purpose) throw new Error("start requires name and purpose, or agents.");
          result = m.summary(m.launchRun(m.prepare({ ...params, name: params.name, purpose: params.purpose }, ctx, ctx), true));
        }
      } else if (params.action === "wait") {
        const ids = params.ids?.length ? [...new Set(params.ids)]
          : [...m.runs.values()].filter((run) => run.fromModel && !run.settled).map((run) => run.id);
        if (!ids.length) result = { outcome: "none", agents: [] };
        else {
          const seconds = Math.min(params.timeoutSeconds ?? WAIT_DEFAULT_SECONDS, WAIT_MAX_SECONDS);
          const progress = (line: string): void => { onUpdate?.({ content: [{ type: "text", text: line }], details: undefined }); };
          const outcome = await m.waitRuns(ids, seconds * 1000, signal, progress, params.until === "any");
          // Unknown or pruned IDs are reported per agent instead of failing the whole wait.
          result = { outcome, agents: ids.map((id) => { const run = m.runs.get(id); return run ? m.briefView(run) : { id, state: "unknown" }; }) };
        }
      } else if (params.action === "list") result = [...m.runs.values()].map(m.summary);
      else if (params.action === "apply") {
        const run = m.find(params.id);
        // Applying writes into the user's checkout outside the permission gate, so the user confirms it.
        if (ctx.mode !== "tui" || !await ctx.ui.confirm(`Apply #${run.id} ${run.job.name}?`, "The main agent asks to bring this agent's branch into your checkout as uncommitted changes.")) {
          throw new Error("The user did not confirm the apply. Nothing was changed.");
        }
        result = { ...m.summary(run), applied: await m.apply(run) };
      }
      else if (params.action === "discard") {
        const run = m.find(params.id);
        // Deleting a branch is the user's call: the model's request is confirmed in the terminal UI.
        const warning = await m.unapplied(run) ? " It holds work that was never applied." : "";
        if (ctx.mode !== "tui" || !await ctx.ui.confirm(`Discard #${run.id} ${run.job.name}?`, `The main agent asks to remove its worktree and delete its branch.${warning}`)) {
          throw new Error("The user did not confirm the discard. The worktree and branch were kept.");
        }
        const { branchDeleted } = await m.discard(run);
        result = { ...m.summary(run), discarded: true, branchDeleted };
      }
      else {
        const run = m.find(params.id);
        if (params.action === "stop") m.stop(run);
        if (params.action === "message") m.message(run, params.message || "", ctx);
        result = { ...m.summary(run), summary: m.answerOf(run), log: jobLog(run.job).slice(-12).map(progressText) };
      }
      // Compact JSON: the parent reads this as context, so no indentation.
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  });
}
