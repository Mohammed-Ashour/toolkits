/** Overlay components: the dashboard, the full-log view and the searchable menu. */
import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
  Box, fuzzyFilter, Markdown, Spacer, Text, Input, Key, matchesKey, SelectList, truncateToWidth, visibleWidth, wrapTextWithAnsi,
  type Component, type Focusable, type SelectItem, type TUI,
} from "@earendil-works/pi-tui";
import {
  agentLine, CONFIDENCE_COLOR, formatCost, isLive, jobLog, progressText, STATE_COLOR, THINKING_COLOR, TIER_COLOR, tokenLabel,
  type AgentView, type Job, type Paint,
} from "./text.ts";

export type DashboardAction = { kind: "log" | "message" | "reply" | "stop" | "apply" | "discard"; id: number } | { kind: "stopAll" };

/** What the dashboard's detail pane shows for the selected agent, beyond its row. */
export interface AgentDetail {
  purpose: string;
  context: string;
  skills: string[];
  /** `7 turns · model 41s · 12 tools 3s · in 120K · out 4.1K`. */
  stats: string;
  /** The newest log lines while live, the answer once finished, or the reason it stopped. */
  recent: string[];
  /** Branch of a worktree writer's worktree, until it is discarded. */
  worktree?: string;
}

/** Footer keys for the selected row. `r` appears only with a pending question, `s` only while the agent is live, `a` and `d` only with a worktree. */
function dashboardHint(row: AgentView | undefined, detail: AgentDetail | undefined): string {
  return [
    "↑↓ select", "Enter log", row?.state === "interrupted" ? "m resume" : "m message",
    ...(row?.question ? ["r reply"] : []),
    ...(row && isLive(row.state) ? ["s stop"] : []),
    ...(detail?.worktree ? ["a apply · d discard"] : []),
    "x stop active", "Esc close",
  ].join(" · ");
}

/** Pads or cuts a line to exactly `width` columns, so two columns line up. */
function fit(line: string, width: number): string {
  const cut = truncateToWidth(line, width);
  return cut + " ".repeat(Math.max(0, width - visibleWidth(cut)));
}

/** The detail pane for one agent, wrapped to `width`. */
export function detailLines(view: AgentView, detail: AgentDetail | undefined, width: number, paint: Paint): string[] {
  const wrap = (text: string, color: Parameters<Paint>[0], max: number): string[] =>
    wrapTextWithAnsi(progressText(text) || " ", Math.max(10, width)).slice(0, max).map((line) => paint(color, line));
  const moved = view.fallbackFrom ? ` · ↻ fell back from ${view.fallbackFrom}` : view.escalatedFrom ? ` · ↻ escalated from ${view.escalatedFrom}` : "";
  const cost = formatCost(view.cost);
  const lines = [
    `${paint("accent", `#${view.id} ${view.name}`)} ${paint(STATE_COLOR[view.state], `· ${view.state}`)}${view.confidence ? paint(CONFIDENCE_COLOR[view.confidence], ` · confidence ${view.confidence}`) : ""}`,
    `${paint(view.tier ? TIER_COLOR[view.tier] : "muted", view.model)} ${paint(THINKING_COLOR[view.thinking], `· ${view.thinking}`)}${paint("muted", moved)}`,
  ];
  if (!detail) return lines.map((line) => truncateToWidth(line, width));
  lines.push(paint("muted", `context ${detail.context} · skills ${detail.skills.length ? detail.skills.join(", ") : "none"}`));
  if (detail.worktree) lines.push(paint("muted", `worktree ${detail.worktree}`));
  lines.push(...wrap(detail.purpose, "text", 3));
  lines.push(paint("muted", `${detail.stats}${cost ? ` · ${cost}` : ""}`));
  const label = view.question ? "question" : isLive(view.state) ? "latest" : view.state === "done" ? "answer" : "reason";
  lines.push(paint("dim", `─ ${label} ${"─".repeat(Math.max(0, width - label.length - 3))}`));
  const recent = view.question ? [view.question] : detail.recent;
  lines.push(...recent.flatMap((line) => wrapTextWithAnsi(progressText(line) || " ", Math.max(10, width))).slice(-6)
    .map((line) => paint(view.question ? "warning" : "muted", line)));
  return lines.map((line) => truncateToWidth(line, width));
}

/**
 * Overlay listing every agent, with a detail pane for the selected one: beside the list in wide
 * terminals, below it in narrow ones. Rows come from `rows()` at each render, so state stays live.
 * Keys resolve to one DashboardAction and close the overlay; the caller acts and reopens it.
 * A key that does not apply to the selected row leaves the dashboard open and shows a notice.
 */
export function createDashboard(options: {
  rows: () => AgentView[]; detail: (id: number) => AgentDetail | undefined; selected?: number;
  tui: Pick<TUI, "requestRender"> & { terminal?: { rows: number } };
  theme: Pick<Theme, "fg">; done: (action?: DashboardAction) => void;
}): Component & { dispose(): void } {
  const { rows, tui, theme } = options;
  const paint: Paint = (color, text) => theme.fg(color, text);
  let selected = options.selected;
  let notice = "";
  let closed = false;
  // Elapsed times only change while an agent is live; otherwise only keys redraw.
  const timer = setInterval(() => { if (rows().some((row) => isLive(row.state))) tui.requestRender(); }, 1000);
  const finish = (action?: DashboardAction): void => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    options.done(action);
  };
  const indexOf = (list: AgentView[]): number => Math.max(0, list.findIndex((view) => view.id === selected));
  const height = (): number => Math.max(5, Math.floor((tui.terminal?.rows || 30) * 0.8) - 6);
  return {
    render(width: number): string[] {
      const list = rows();
      const index = indexOf(list);
      const run = list[index];
      const active = list.filter((row) => isLive(row.state)).length;
      const tokens = list.reduce((sum, row) => sum + row.tokens, 0);
      const cost = formatCost(list.reduce((sum, row) => sum + row.cost, 0));
      const header = `${paint("accent", "Mini-agents")} ${paint("muted", `· ${active} active · ${list.length} total${tokens > 0 ? ` · ${tokenLabel(tokens)}` : ""}${cost ? ` · ${cost}` : ""}`)}`;
      const detail = run && options.detail(run.id);
      const footer = notice ? paint("warning", notice) : paint("muted", dashboardHint(run, detail));
      if (!run) return [header, paint("muted", "No mini-agents yet. Start one with /mini-agents name: purpose, or ask the main agent."), footer].map((line) => truncateToWidth(line, width));
      const wide = width >= 100;
      const listWidth = wide ? Math.min(56, Math.floor(width * 0.45)) : width;
      const paneWidth = wide ? width - listWidth - 3 : width;
      const pane = detailLines(run, detail, paneWidth, paint);
      const view = Math.max(3, wide ? height() : height() - pane.length - 1);
      const start = Math.min(Math.max(0, index - Math.floor(view / 2)), Math.max(0, list.length - view));
      const body = list.slice(start, start + view).map((row, offset) =>
        `${start + offset === index ? paint("accent", "› ") : "  "}${agentLine(row, Math.max(1, listWidth - 2), paint)}`);
      const lines = wide
        ? Array.from({ length: Math.min(height(), Math.max(body.length, pane.length)) }, (_, i) => `${fit(body[i] ?? "", listWidth)}${paint("dim", " │ ")}${pane[i] ?? ""}`)
        : [...body, paint("dim", "─".repeat(width)), ...pane];
      return [header, ...lines, footer].map((line) => truncateToWidth(line, width));
    },
    handleInput(data: string): void {
      const list = rows();
      const index = indexOf(list);
      const run = list[index];
      notice = "";
      if (matchesKey(data, Key.escape) || data === "q") { finish(); return; }
      if (matchesKey(data, Key.up)) { if (run) selected = list[Math.max(0, index - 1)]!.id; }
      else if (matchesKey(data, Key.down)) { if (run) selected = list[Math.min(list.length - 1, index + 1)]!.id; }
      else if (data === "x") { if (list.length) finish({ kind: "stopAll" }); return; }
      else if (!run) return;
      else if (matchesKey(data, Key.enter)) finish({ kind: "log", id: run.id });
      else if (data === "m") finish({ kind: "message", id: run.id });
      else if (data === "r") {
        if (run.question) finish({ kind: "reply", id: run.id });
        else notice = `#${run.id} has no question waiting.`;
      }
      else if (data === "a" || data === "d") {
        if (options.detail(run.id)?.worktree) finish({ kind: data === "a" ? "apply" : "discard", id: run.id });
        else notice = `#${run.id} has no worktree.`;
      }
      else if (data === "s") {
        if (isLive(run.state)) finish({ kind: "stop", id: run.id });
        else notice = `#${run.id} has finished, so there is nothing to stop. m sends a follow-up.`;
      }
      tui.requestRender();
    },
    invalidate(): void {},
    dispose(): void { clearInterval(timer); },
  };
}

/** Read-only, live-updating view of one job's log. Follows the tail until the user scrolls. */
export function createPeekView(
  title: () => string, job: Job, tui: Pick<TUI, "requestRender"> & { terminal?: { rows: number } },
  theme: Pick<Theme, "fg">, done: () => void,
): Component & { dispose(): void } {
  let fromBottom = 0;
  const timer = setInterval(() => tui.requestRender(), 500);
  const height = (): number => Math.max(5, Math.floor((tui.terminal?.rows || 30) * 0.8) - 3);
  return {
    render(width: number): string[] {
      const lines = jobLog(job).flatMap((line) => wrapTextWithAnsi(progressText(line) || " ", Math.max(10, width)));
      const view = height();
      fromBottom = Math.min(fromBottom, Math.max(0, lines.length - view));
      const end = lines.length - fromBottom;
      const body = lines.slice(Math.max(0, end - view), end);
      const hint = fromBottom ? `↑${fromBottom} · End follows` : "following";
      return [
        theme.fg("accent", title()),
        ...(body.length ? body : [theme.fg("muted", "Waiting for activity...")]),
        theme.fg("muted", `↑↓ PgUp PgDn scroll · ${hint} · Esc close`),
      ].map((line) => truncateToWidth(line, width));
    },
    handleInput(data: string): void {
      const page = height() - 1;
      if (matchesKey(data, Key.escape) || data === "q") { done(); return; }
      if (matchesKey(data, Key.up)) fromBottom++;
      else if (matchesKey(data, Key.down)) fromBottom = Math.max(0, fromBottom - 1);
      else if (matchesKey(data, Key.pageUp)) fromBottom += page;
      else if (matchesKey(data, Key.pageDown)) fromBottom = Math.max(0, fromBottom - page);
      else if (matchesKey(data, Key.end)) fromBottom = 0;
      else if (matchesKey(data, Key.home)) fromBottom = Number.MAX_SAFE_INTEGER;
      tui.requestRender();
    },
    invalidate(): void {},
    dispose(): void { clearInterval(timer); },
  };
}


/** Build a searchable menu using Pi's input, fuzzy matching, and selection components. */
export function createSearchMenu(
  title: string, items: SelectItem[], theme: Pick<Theme, "fg">,
  done: (selected: string | undefined) => void, refresh: () => void,
): Component & Focusable {
  const search = new Input({ prompt: "Search: ", placeholder: "Type to filter" });
  const listTheme = {
    selectedPrefix: (text: string): string => theme.fg("accent", text),
    selectedText: (text: string): string => theme.fg("accent", text),
    description: (text: string): string => theme.fg("muted", text),
    scrollInfo: (text: string): string => theme.fg("muted", text),
    noMatch: (text: string): string => theme.fg("warning", text),
  };
  const makeList = (query: string): SelectList => {
    const list = new SelectList(fuzzyFilter(items, query, (item) => item.value), 10, listTheme);
    list.onSelect = (item): void => done(item.value);
    list.onCancel = (): void => done(undefined);
    return list;
  };
  let list = makeList("");
  return {
    get focused(): boolean { return search.focused; },
    set focused(value: boolean) { search.focused = value; },
    render(width: number): string[] {
      return [theme.fg("accent", title), ...search.render(width), ...list.render(width),
        theme.fg("muted", "Type to search · ↑↓ select · Enter save · Esc cancel"),
      ].map((line) => truncateToWidth(line, width));
    },
    handleInput(data: string): void {
      if ([Key.up, Key.down, Key.enter, Key.escape].some((key) => matchesKey(data, key))) {
        list.handleInput(data);
      } else {
        const previous = search.getValue();
        search.handleInput(data);
        if (search.getValue() !== previous) list = makeList(search.getValue());
      }
      refresh();
    },
    invalidate(): void { search.invalidate(); list.invalidate(); },
  };
}

/** Lines of a collapsed result card's body; the rest shows on expand. */
export const CARD_LINES = 8;

/**
 * A result or question in the chat: the first line of `text` as a colored header, the rest as Markdown,
 * collapsed to CARD_LINES unless expanded. Only the display changes; the model still reads `text`.
 */
export function messageCard(text: string, color: Parameters<Theme["fg"]>[0], expanded: boolean, expandHint: string, outputPad: number,
  theme: Pick<Theme, "fg" | "bg" | "bold">): Component {
  const [header = "", ...rest] = text.split("\n");
  const body = rest.join("\n").trim();
  const box = new Box(outputPad, 1, (line) => theme.bg("customMessageBg", line));
  box.addChild(new Text(theme.fg(color, theme.bold(header)), 0, 0));
  if (!body) return box;
  const markdown = new Markdown(body, 0, 0, getMarkdownTheme(), { color: (line) => theme.fg("customMessageText", line) });
  box.addChild(new Spacer(1));
  box.addChild({
    render(width: number): string[] {
      const lines = markdown.render(width);
      if (expanded || lines.length <= CARD_LINES + 1) return [...lines];
      return [...lines.slice(0, CARD_LINES), theme.fg("dim", truncateToWidth(`… ${lines.length - CARD_LINES} more lines · ${expandHint}`, Math.max(1, width)))];
    },
    invalidate(): void { markdown.invalidate(); },
  });
  return box;
}
