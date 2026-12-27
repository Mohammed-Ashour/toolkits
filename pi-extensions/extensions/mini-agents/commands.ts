/** The `/mini-agents` command, the Ctrl+\\ dashboard shortcut and the dashboard loop. */
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { START_TOOL } from "./child.ts";
import { overlayOptions } from "./config.ts";
import { configOptions } from "./routing.ts";
import type { Manager, Run } from "./run.ts";
import { progressText } from "./text.ts";
import { createDashboard, createPeekView, type DashboardAction } from "./ui.ts";

/** What `/mini-agents [flags] <name>: <purpose>` asks for. */
export interface StartCommand {
  name: string; purpose: string; readOnly?: false; web?: true; pr: boolean;
  context?: string; skills?: string[]; isolation?: "worktree";
}
/**
 * Parses a start command. `--context` and `--skills` take the next word, or a double-quoted
 * phrase; `--write`, `--worktree` (which implies `--write`), `--web` and `--pr` stand alone.
 * Everything else is `name: purpose`.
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
    } else if (["--write", "--worktree", "--web", "--pr"].includes(word)) flags.add(word);
    else rest.push(word);
  }
  const request = rest.join(" ");
  const separator = request.indexOf(":");
  if (separator < 1) throw new Error("Use <name>: <purpose>, for example tests: check parser coverage.");
  return {
    name: request.slice(0, separator).trim(), purpose: request.slice(separator + 1).trim(), pr: flags.has("--pr"),
    ...(flags.has("--write") || flags.has("--worktree") ? { readOnly: false as const } : {}),
    ...(flags.has("--worktree") ? { isolation: "worktree" as const } : {}), ...(flags.has("--web") ? { web: true as const } : {}),
    ...(valued["--context"] ? { context: valued["--context"] } : {}),
    ...(valued["--skills"] ? { skills: valued["--skills"].split(",").map((name) => name.trim()).filter(Boolean) } : {}),
  };
}


/** What an apply did, for a notice. */
function appliedText(run: Run, applied: { files: string[]; conflicts: string[] }): string {
  if (!applied.files.length) return `#${run.id} ${run.job.name}: its branch has no changes to apply.`;
  const conflicts = applied.conflicts.length ? `\nConflicts to resolve: ${applied.conflicts.join(", ")}` : "";
  return `Applied #${run.id} ${run.job.name} to your checkout, uncommitted: ${applied.files.join(", ")}${conflicts}`;
}

export function registerCommands(pi: ExtensionAPI, m: Manager, configCommand: (ctx: ExtensionCommandContext, tail: string) => Promise<void>): void {
  async function choose(ctx: ExtensionCommandContext, id?: string, waiting = false): Promise<Run | undefined> {
    if (id) return m.find(Number(id.replace(/^#/, "")));
    const candidates = [...m.runs.values()].filter((run) => !waiting || run.job.question);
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
        tui, theme, selected: current, rows: m.dashboardRows, detail: m.dashboardDetail, done,
      }), overlayOptions);
      if (!action) return;
      try {
        if (action.kind === "stopAll") {
          const live = [...m.runs.values()].filter(m.active);
          if (!live.length) { ctx.ui.notify("No active mini-agents.", "info"); continue; }
          if (await ctx.ui.confirm("Stop active mini-agents?", `Stops ${live.length} running. Cancellation does not undo edits.`)) for (const run of live) m.stop(run);
          continue;
        }
        current = action.id;
        const run = m.find(action.id);
        if (action.kind === "stop") m.stop(run);
        else if (action.kind === "apply") await apply(ctx, run);
        else if (action.kind === "discard") await discard(ctx, run);
        else if (action.kind === "log") {
          await ctx.ui.custom<void>((tui, theme, _keys, done) => createPeekView(() => `#${run.id} ${run.job.name} · ${run.job.activity}`, run.job, tui, theme, done), overlayOptions);
        } else {
          if (action.kind === "reply" && !run.job.question) throw new Error("No question is waiting for this agent.");
          m.ensureMessageable(run);
          const text = await ctx.ui.input(`${action.kind === "reply" ? "Reply to" : "Message"} #${run.id} ${run.job.name}`, run.job.question?.text);
          if (text?.trim()) m.message(run, text, ctx);
        }
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    }
  }

  async function apply(ctx: ExtensionContext, run: Run): Promise<void> {
    const applied = await m.apply(run);
    ctx.ui.notify(appliedText(run, applied), applied.conflicts.length ? "warning" : "info");
  }
  async function discard(ctx: ExtensionContext, run: Run): Promise<void> {
    const warning = await m.unapplied(run) ? " It holds work that was never applied." : "";
    if (!await ctx.ui.confirm(`Discard #${run.id} ${run.job.name}?`, `Removes its worktree and deletes its branch.${warning}`)) return;
    const { branchDeleted } = await m.discard(run);
    ctx.ui.notify(branchDeleted ? `Discarded the worktree and branch of #${run.id} ${run.job.name}.`
      : `Removed #${run.id}'s worktree record. Its branch was kept: Git no longer had it checked out there, so it may not be the agent's.`, "info");
  }

  const help = [
    "/mini-agents                 dashboard of all agents (also Ctrl+\\): ↑↓ select · Enter log · m message · r reply · s stop · a apply · d discard · x stop active",
    "/mini-agents [--context none|project|conversation] [--skills a,b] [--write|--worktree] [--web] [--pr] <name>: <purpose>",
    "/mini-agents list | help",
    "/mini-agents config          settings panel: model, routing, budget, free models, thinking, blocked models (each change saved at once)",
    "/mini-agents config model <provider/id|auto> | routing on|off | budget <frugal|balanced|max> | free on|off",
    "/mini-agents config thinking <fast|default|strong> <level> | deny [add|remove|clear] <globs>",
    "/mini-agents peek [id] | peek log [id] | peek close",
    "/mini-agents message <id> <text> | reply <id> <answer>",
    "/mini-agents stop [id|all]",
    "/mini-agents apply <id> | discard <id>   bring a worktree agent's branch into your checkout (uncommitted), or delete it",
    "Outside the terminal UI, bare config prints the settings and the tier preview.",
    "Read-only by default. --write uses the parent's checked tools in the shared checkout, one writer at a time.",
    "--worktree does the same in a new Git worktree and branch, so several can run at once.",
    "Messages queue after current work, answer pending questions, or resume a completed or interrupted conversation.",
  ];

  // Ctrl+\ is free in Pi's defaults (docs/keybindings.md) and every terminal sends it (0x1c)
  // without extra settings, unlike Alt/Option on macOS. Rebind with the keybindings file if needed.
  pi.registerShortcut("ctrl+\\", {
    description: "Open the mini-agents dashboard",
    handler: async (ctx) => {
      if (ctx.mode !== "tui") return;
      m.bindUI(ctx);
      await openDashboard(ctx);
    },
  });

  pi.registerCommand("mini-agents", {
    description: "Named background agents: dashboard (no args), start, list, peek, message, reply, stop, apply, discard, config, help",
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
      const items = ["list", "config", "peek", "message", "reply", "stop", "apply", "discard", "help", "--context", "--skills", "--write", "--worktree", "--web", "--pr"]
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
      m.bindUI(ctx);
      m.setSkills(ctx.getSystemPromptOptions().skills || []);
      try {
        if (!args.trim()) { await openDashboard(ctx); return; }
        const [command, ...rest] = args.trim().split(/\s+/);
        if (command === "help") { ctx.ui.notify(help.join("\n"), "info"); return; }
        if (command === "list") { ctx.ui.notify([...m.runs.values()].map((run) => `#${run.id} ${run.job.name} · ${run.job.state} · ${run.task}${run.job.question ? ` · Question: ${run.job.question.text}` : ""}`).join("\n") || "No mini-agents yet.", "info"); return; }
        if (command === "peek" && rest[0] === "close") { m.setPeek(undefined); return; }
        if (command === "apply" || command === "discard") {
          const run = await choose(ctx, rest[0]);
          if (run) await (command === "apply" ? apply : discard)(ctx, run);
          return;
        }
        if (["peek", "stop", "message", "reply"].includes(command)) {
          if (command === "stop" && rest[0] === "all") { for (const run of m.runs.values()) m.stop(run); return; }
          const fullLog = command === "peek" && rest[0] === "log";
          const run = await choose(ctx, rest[fullLog ? 1 : 0], command === "reply");
          if (!run) return;
          if (command === "stop") { m.stop(run); return; }
          if (command === "message" || command === "reply") {
            if (command === "reply" && !run.job.question) throw new Error("No question is waiting for this agent.");
            const text = rest.slice(1).join(" ") || await ctx.ui.input(`Message #${run.id} ${run.job.name}`, run.job.question?.text);
            if (text?.trim()) m.message(run, text, ctx);
            return;
          }
          if (fullLog) await ctx.ui.custom<void>((tui, theme, _keys, done) => createPeekView(() => `#${run.id} ${run.job.name} · ${run.job.activity}`, run.job, tui, theme, done), overlayOptions);
          else { m.setPeek(run); }
          return;
        }
        const params = parseStartCommand(args);
        if (params.readOnly !== false) { await m.start(params, ctx); return; }
        const isolated = params.isolation === "worktree";
        if (!isolated) m.ensureWriterAvailable();
        if (!pi.getActiveTools().includes(START_TOOL)) throw new Error(`Enable ${START_TOOL} before starting a writable agent.`);
        if (!await ctx.ui.confirm("Start writable mini-agent?", isolated
          ? "It uses this session's checked tools in a new Git worktree and branch. Apply or discard its work when it finishes."
          : "It uses this session's checked tools in your current checkout. Avoid editing the same files.")) return;
        await m.start(params, ctx, undefined, true);
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    },
  });
}
