/** Overlay components: the dashboard, the full-log view and the searchable menu. */
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  fuzzyFilter, Input, Key, matchesKey, SelectList, truncateToWidth, wrapTextWithAnsi,
  type Component, type Focusable, type SelectItem, type TUI,
} from "@earendil-works/pi-tui";
import { agentLine, formatCost, isLive, jobLog, progressText, tokenLabel, type AgentView, type Job, type Paint } from "./text.ts";

export type DashboardAction = { kind: "log" | "message" | "reply" | "stop"; id: number } | { kind: "stopAll" };
/** Footer keys for the selected row. `r` appears only with a pending question; `s` only while the agent is live. */
function dashboardHint(row: AgentView | undefined): string {
  return [
    "↑↓ select", "Enter log", "m message",
    ...(row?.question ? ["r reply"] : []),
    ...(row && isLive(row.state) ? ["s stop"] : []),
    "x stop active", "Esc close",
  ].join(" · ");
}

/**
 * Overlay listing every agent. Rows come from `rows()` at each render, so state stays live.
 * Keys resolve to one DashboardAction and close the overlay; the caller acts and reopens it.
 * A key that does not apply to the selected row leaves the dashboard open and shows a notice.
 */
export function createDashboard(options: {
  rows: () => AgentView[]; selected?: number; tui: Pick<TUI, "requestRender"> & { terminal?: { rows: number } };
  theme: Pick<Theme, "fg">; done: (action?: DashboardAction) => void;
}): Component & { dispose(): void } {
  const { rows, tui, theme } = options;
  const paint: Paint = (color, text) => theme.fg(color, text);
  let selected = options.selected;
  let notice = "";
  let closed = false;
  const timer = setInterval(() => tui.requestRender(), 1000);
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
      const view = height();
      const start = Math.min(Math.max(0, index - Math.floor(view / 2)), Math.max(0, list.length - view));
      const active = list.filter((row) => row.state === "starting" || row.state === "running").length;
      const tokens = list.reduce((sum, row) => sum + row.tokens, 0);
      const cost = formatCost(list.reduce((sum, row) => sum + row.cost, 0));
      const body = list.length
        ? list.slice(start, start + view).map((row, offset) => {
          const current = start + offset === index;
          return `${current ? paint("accent", "› ") : "  "}${agentLine(row, Math.max(1, width - 2), paint)}`;
        })
        : [paint("muted", "No mini-agents yet. Start one with /mini-agents name: purpose.")];
      return [
        `${paint("accent", "Mini-agents")} ${paint("muted", `· ${active} active · ${list.length} total${tokens > 0 ? ` · ${tokenLabel(tokens)}` : ""}${cost ? ` · ${cost}` : ""}`)}`,
        ...body,
        notice ? paint("warning", notice) : paint("muted", dashboardHint(run)),
      ].map((line) => truncateToWidth(line, width));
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
