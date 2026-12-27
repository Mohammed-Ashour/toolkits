/**
 * `/mini-agents config`: the saved model, routing settings and blocked models, as commands and as a
 * settings panel. Every change goes through routing.ts, so both paths validate the same way.
 */
import { existsSync, readFileSync } from "node:fs";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  Input, Key, matchesKey, SettingsList, truncateToWidth,
  type Component, type Focusable, type OverlayOptions, type SelectItem, type SettingItem, type SettingsListTheme,
} from "@earendil-works/pi-tui";
import { alwaysDenied, BUDGETS, keyOf, matchesAny, unquote, THINKING_LEVELS, TIERS, type ModelInfo } from "./models.ts";
import { routingPatch, routingPreview, routingState, routingSummary, SETTINGS_USAGE, type RoutingState } from "./routing.ts";
import { readDefaults, readSettings, saveDefault, updateSettingsFile } from "./settings.ts";
import { createSearchMenu } from "./ui.ts";

/** Model menu entry that clears the saved model. Has no slash, so it can't collide with a model. */
const AUTO_MODEL = "auto";
export const AUTO_LABEL = "auto (by purpose)";
export const overlayOptions: { overlay: true; overlayOptions: OverlayOptions } = { overlay: true, overlayOptions: { width: "90%", maxHeight: "80%", anchor: "center" } };

/** The saved model as written in the settings file, or undefined for auto. */
function savedModelOf(state: RoutingState): string | undefined {
  const model = state.raw.model;
  return typeof model === "string" && model ? model : undefined;
}
/** Block patterns from typed text: commas separate them when given, so a pattern may contain spaces; otherwise whitespace does. Quotes are stripped. */
function blockPatterns(text: string): string[] {
  const trimmed = text.trim();
  return (trimmed.includes(",") ? trimmed.split(",") : trimmed.split(/\s+/)).map(unquote).filter(Boolean);
}
/** The routing words for one panel change, so the panel and the command share one validation path. */
function panelWords(id: string, value: string): string[] {
  if (id === "routing") return [value];
  if (id === "budget" || id === "free") return [id, value];
  return ["thinking", id.slice("thinking.".length), value];
}

/** The config command for one settings file. */
export function createConfig(configPath: string): { configCommand: (ctx: ExtensionCommandContext, tail: string) => Promise<void> } {
  /** Adds, removes or clears blocks and returns notes about the change. The caller has checked `action`. */
  function editBlocks(action: string, patterns: string[], models: ModelInfo[]): string[] {
    const saved = readSettings(configPath).deny;
    const notes: string[] = [];
    if (action === "add" && patterns.length) {
      updateSettingsFile(configPath, { deny: [...new Set([...saved, ...patterns])] });
      const hits = models.filter((m) => matchesAny(m, patterns)).map(keyOf);
      notes.push(hits.length ? `Matches now: ${hits.join(", ")}` : "Matches no available model yet; it applies when one appears.");
    } else if (action === "remove" && patterns.length) {
      const missing = patterns.filter((p) => !saved.includes(p));
      updateSettingsFile(configPath, { deny: saved.filter((p) => !patterns.includes(p)) });
      if (missing.length) notes.push(`Not in saved blocks: ${missing.join(", ")}`);
    } else if (action === "clear") {
      updateSettingsFile(configPath, { deny: [] });
    }
    return notes;
  }
  /** `/mini-agents config deny`: lists the blocks, or adds, removes or clears them. Blocks apply to routing only. */
  function denyCommand(tail: string, models: ModelInfo[]): string {
    readDefaults(configPath);  // refuse to edit a malformed settings file
    const trimmed = tail.trim();
    const action = trimmed.split(/\s+/)[0] ?? "";
    if (action && !["add", "remove", "clear"].includes(action)) {
      return "Usage: /mini-agents config deny [add|remove|clear] <globs>, comma-separated if a pattern has spaces";
    }
    const notes = editBlocks(action, blockPatterns(trimmed.slice(action.length)), models);
    const list = readSettings(configPath).deny;
    return [...notes,
      `Blocked: ${list.length ? list.join(", ") : "none"}`,
      "Always blocked: Sonnet 5.5 in any spelling (built in)",
      "Blocks apply to purpose routing only. An explicit or saved model is used as chosen.",
    ].join("\n");
  }
  /** Saves the model default, or clears it for `auto`. Only an available model is accepted, and never Sonnet 5.5. */
  function modelChange(value: string, available: ModelInfo[]): string {
    if (value === AUTO_MODEL) { saveDefault(configPath, undefined); return `Mini-agent model: ${AUTO_LABEL}`; }
    const model = available.find((candidate) => keyOf(candidate) === value);
    if (!model) throw new Error(`${value} is not an available model. Use provider/model-id, or auto.`);
    if (alwaysDenied(model)) throw new Error(`${value} is blocked: Sonnet 5.5 is never used. Pick another model.`);
    saveDefault(configPath, value);
    return `Mini-agent model: ${value}`;
  }

  /** Routing settings as saved. Throws, naming the file, when it cannot be parsed, so nothing is saved over it. */
  function loadRouting(): RoutingState {
    try {
      readDefaults(configPath);
      return routingState(existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : undefined);
    } catch (error) {
      throw new Error(`${configPath} cannot be read (${error instanceof Error ? error.message : String(error)}). Fix or remove it; settings were not saved.`);
    }
  }
  /** Applies one routing change and returns the resulting summary. Bad words or an unreadable file save nothing. */
  function changeRouting(words: string[]): string {
    updateSettingsFile(configPath, routingPatch(words, loadRouting()));
    return routingSummary(loadRouting());
  }
  /** Everything `config` shows, as text: model, routing summary, tier preview, blocks and presets. */
  function configText(ctx: ExtensionCommandContext): string {
    const state = loadRouting();
    const saved = savedModelOf(state);
    return [
      `Model: ${saved ?? AUTO_LABEL}`,
      routingSummary(state),
      ...routingPreview(ctx.modelRegistry.getAvailable() as ModelInfo[], ctx.model as ModelInfo | undefined, state.settings),
      `Blocked: ${state.settings.deny.join(", ") || "none"}`,
      SETTINGS_USAGE,
    ].join("\n");
  }
  /**
   * Settings panel: one list over the model, routing and blocks. Each change is saved at once,
   * and the tier preview is recomputed from the saved settings.
   */
  async function openConfigPanel(ctx: ExtensionCommandContext): Promise<void> {
    const initial = loadRouting();
    const models = ctx.modelRegistry.getAvailable() as ModelInfo[];
    const parent = ctx.model as ModelInfo | undefined;
    await ctx.ui.custom<void>((tui, theme, _keys, done) => {
      let state = initial;
      let preview: string[] = [];
      let notice = "";
      const values = (): Record<string, string> => ({
        model: savedModelOf(state) ?? AUTO_LABEL,
        routing: state.settings.routing ? "on" : "off",
        budget: state.settings.budget,
        free: state.settings.includeFree ? "on" : "off",
        ...Object.fromEntries(TIERS.map((tier) => [`thinking.${tier}`, state.settings.thinking[tier]])),
        blocked: state.settings.deny.length ? `${state.settings.deny.length} blocked` : "none",
      });
      const modelMenu = (close: (value?: string) => void): Component & Focusable => {
        const items: SelectItem[] = [{ value: AUTO_MODEL, label: AUTO_LABEL },
          ...models.filter((model) => !alwaysDenied(model)).map((model) => ({ value: keyOf(model), label: keyOf(model) }))];
        const menu = createSearchMenu("Mini-agent model", items, theme, close, () => tui.requestRender());
        menu.focused = true;
        return menu;
      };
      /** Select a pattern to unblock it, or add one. Every change is saved at once and the panel is refreshed. */
      const blockedMenu = (close: () => void): Component => {
        let index = 0;
        let message = "";
        let adding: Input | undefined;
        const run = (action: string, patterns: string[]): void => {
          try { message = editBlocks(action, patterns, models).join(" "); } catch (error) { message = error instanceof Error ? error.message : String(error); }
          reload();
        };
        const addInput = (): Input => {
          const input = new Input({ placeholder: "glob, or several separated by commas" });
          input.focused = true;
          input.onSubmit = (text) => { adding = undefined; if (text.trim()) run("add", blockPatterns(text)); };
          input.onEscape = () => { adding = undefined; };
          return input;
        };
        return {
          render: (width: number): string[] => {
            const patterns = state.settings.deny;
            const rows = [...patterns, "+ Add pattern"].map((text, i) => i === index ? theme.fg("accent", `→ ${text}`) : `  ${text}`);
            return [
              theme.fg("accent", "Blocked models: routing never picks these"),
              ...(patterns.length ? [] : ["  none saved"]),
              ...rows,
              ...(adding ? adding.render(width) : []),
              theme.fg("muted", message),
              theme.fg("muted", adding ? "Enter adds · Esc cancels" : "Enter removes the selected pattern or adds one · Esc goes back"),
            ].map((line) => truncateToWidth(line, width));
          },
          handleInput: (data: string): void => {
            if (adding) { adding.handleInput(data); return; }
            const count = state.settings.deny.length;
            if (matchesKey(data, Key.up)) index = Math.max(0, index - 1);
            else if (matchesKey(data, Key.down)) index = Math.min(count, index + 1);
            else if (matchesKey(data, Key.enter)) {
              if (index === count) adding = addInput();
              else run("remove", [state.settings.deny[index]!]);
              index = Math.min(index, state.settings.deny.length);
            } else if (matchesKey(data, Key.escape)) close();
          },
          invalidate: (): void => {},
        };
      };
      const items: SettingItem[] = [
        { id: "model", label: "Model", currentValue: "", description: "auto (by purpose) picks each agent's model from its purpose. Choose a model to use it for every agent.",
          submenu: (_value, close) => modelMenu(close) },
        { id: "routing", label: "Routing", values: ["on", "off"], currentValue: "", description: "Pick each agent's model and thinking level from its purpose. Off uses the parent model." },
        { id: "budget", label: "Budget", values: [...BUDGETS], currentValue: "", description: "How far up the model range each tier goes: frugal, balanced or max." },
        { id: "free", label: "Include free models", values: ["off", "on"], currentValue: "", description: "Allow zero-priced models from providers that also sell priced ones." },
        ...TIERS.map((tier): SettingItem => ({
          id: `thinking.${tier}`, label: `Thinking: ${tier}`, values: [...THINKING_LEVELS], currentValue: "",
          description: `Thinking level for ${tier} agents.`,
        })),
        { id: "blocked", label: "Blocked models", currentValue: "", description: "Enter lists the blocked models. Select one to unblock it, or add a pattern.",
          submenu: (_value, close) => blockedMenu(close) },
      ];
      // The list takes the theme this panel was given, the same way the model menu does.
      const listTheme: SettingsListTheme = {
        label: (text, selected) => selected ? theme.fg("accent", text) : text,
        value: (text, selected) => theme.fg(selected ? "accent" : "muted", text),
        description: (text) => theme.fg("dim", text),
        cursor: theme.fg("accent", "→ "),
        hint: (text) => theme.fg("dim", text),
      };
      const reload = (): void => {
        try { state = loadRouting(); } catch (error) { notice = error instanceof Error ? error.message : String(error); }
        const saved = savedModelOf(state);
        preview = [
          ...(saved ? [`Saved model ${saved} is used for every agent. Choose auto (by purpose) to route again.`] : []),
          ...routingPreview(models, parent, state.settings),
        ];
        for (const [id, value] of Object.entries(values())) list.updateValue(id, value);
      };
      const list = new SettingsList(items, items.length, listTheme, (id, value) => {
        try {
          if (id === "model") modelChange(value, models);
          else changeRouting(panelWords(id, value));
          notice = "";
        } catch (error) {
          notice = error instanceof Error ? error.message : String(error);
        }
        reload();
      }, () => done());
      reload();
      return {
        capturesViewportInput: list.capturesViewportInput,
        render: (width: number): string[] => [
          theme.fg("accent", "Mini-agent settings"),
          ...list.render(width),
          "",
          ...preview.map((line) => theme.fg("muted", line)),
          ...(notice ? [theme.fg("error", notice)] : []),
        ].map((line) => truncateToWidth(line, width)),
        handleInput: (data: string): void => { list.handleInput(data); tui.requestRender(); },
        invalidate: (): void => list.invalidate(),
        dispose: (): void => {},
      };
    }, overlayOptions);
  }
  /**
   * `/mini-agents config`. No words open the panel in the TUI, or print the settings otherwise. `model`, `routing`,
   * `budget`, `free`, `thinking` and `deny` each change or show one part.
   */
  async function configCommand(ctx: ExtensionCommandContext, tail: string): Promise<void> {
    const [sub = "", ...rest] = tail.split(/\s+/).filter(Boolean);
    if (!sub) {
      if (ctx.mode === "tui") await openConfigPanel(ctx);
      else ctx.ui.notify(configText(ctx), "info");
      return;
    }
    if (sub === "model") {
      if (rest.length !== 1) throw new Error("Usage: /mini-agents config model <provider/id|auto>");
      ctx.ui.notify(modelChange(rest[0]!, ctx.modelRegistry.getAvailable() as ModelInfo[]), "info");
      return;
    }
    if (sub === "routing") {
      if (rest.length !== 1 || !["on", "off"].includes(rest[0]!)) throw new Error(`routing takes on or off. ${SETTINGS_USAGE}`);
      ctx.ui.notify(changeRouting(rest), "info");
      return;
    }
    if (["budget", "free", "thinking"].includes(sub)) { ctx.ui.notify(changeRouting([sub, ...rest]), "info"); return; }
    if (sub === "deny") { ctx.ui.notify(denyCommand(tail.slice(sub.length), ctx.modelRegistry.getAvailable() as ModelInfo[]), "info"); return; }
    throw new Error(`Unknown config setting "${sub}". ${SETTINGS_USAGE}`);
  }
  return { configCommand };
}
