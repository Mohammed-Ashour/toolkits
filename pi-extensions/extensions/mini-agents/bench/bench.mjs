#!/usr/bin/env node
/**
 * Repeatable, model-free benchmark of mini-agents' in-process cost.
 *
 * A local server plays a deterministic streaming model: each agent makes TURNS tool-call turns
 * (reading fixture files) and then streams a long answer in many small text deltas. Nothing is
 * paid for and nothing touches the user's Pi directory: runs go to a temporary agent directory.
 *
 *   node bench/bench.mjs                       # 3 agents, defaults
 *   AGENTS=6 TURNS=20 DELTAS=800 node bench/bench.mjs
 *   SKILLS=real node bench/bench.mjs           # list the user's installed skills in each child prompt (read-only)
 *   SHARED=1 node bench/bench.mjs              # pass the fixture files as shared context; agents still read them
 *
 * Prints one JSON object: wall time, per-agent startup (launch to first model request) and total
 * time, model requests and their sizes, widget updates and renders, and main-thread event-loop lag.
 * sharedPrefixChars is how many leading characters of the first request (system prompt, then the first
 * user message) the first two agents have in common: what a provider's prompt cache could reuse.
 * uncachedRequestBytes estimates what a prefix cache could not serve: each agent's growth over its
 * previous request, and its first request less what an earlier agent already sent.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir, homedir } from "node:os";
import { dirname, join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const AGENTS = Number(process.env.AGENTS || 3);
const TURNS = Number(process.env.TURNS || 10);
const DELTAS = Number(process.env.DELTAS || 400);
const DELTA_MS = Number(process.env.DELTA_MS ?? 2);
const LATENCY_MS = Number(process.env.LATENCY_MS ?? 50);
const FILE_LINES = Number(process.env.FILE_LINES || 400);

const binary = process.env.PI_BIN || (process.env.PATH || "").split(":").map((d) => join(d, "pi")).find(existsSync);
let host = process.env.PI_PACKAGE_DIR || dirname(realpathSync(binary));
while (!existsSync(join(host, "dist/index.js"))) host = dirname(host);
const corePath = join(host, "dist/index.js");
const realAgentDir = join(homedir(), ".pi", "agent");
const temporary = mkdtempSync(join(tmpdir(), "mini-agents-bench-"));
const agentDir = join(temporary, "agent");
mkdirSync(agentDir);
// Remove the temporary directory, which may hold a copied credential, however the run ends.
process.on("exit", () => rmSync(temporary, { recursive: true, force: true }));
process.on("SIGINT", () => process.exit(130));
if (existsSync(join(realAgentDir, "AGENTS.md"))) copyFileSync(join(realAgentDir, "AGENTS.md"), join(agentDir, "AGENTS.md"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";

const core = await import(pathToFileURL(corePath));
const requirePi = createRequire(join(host, "package.json"));
const dependencyPath = (name) => requirePi.resolve.paths(name).map((base) => join(base, name, "dist/index.js")).find(existsSync);
const { createJiti } = requirePi("jiti");
const jiti = createJiti(import.meta.url, { moduleCache: false, alias: {
  typebox: requirePi.resolve("typebox"), "@earendil-works/pi-coding-agent": corePath,
  "@earendil-works/pi-ai": dependencyPath("@earendil-works/pi-ai"), "@earendil-works/pi-tui": dependencyPath("@earendil-works/pi-tui"),
} });
// INDEX=<path to index.ts> benchmarks another copy of the extension, e.g. the base commit's.
const extension = await jiti.import(process.env.INDEX || new URL("../index.ts", import.meta.url).pathname);

// Fixture checkout: a git repo with a few source files.
const repo = process.env.REPO || join(temporary, "repo");
if (!process.env.REPO) mkdirSync(repo);
if (!process.env.REPO) for (let file = 0; file < 4; file++) {
  writeFileSync(join(repo, `module${file}.ts`), Array.from({ length: FILE_LINES }, (_, line) =>
    `export function f${file}_${line}(value: number): number { return value * ${line} + ${file}; }`).join("\n"));
}

const textOf = (message) => typeof message?.content === "string" ? message.content : (message?.content ?? []).map((part) => part.text ?? "").join("");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const requests = [];
const firstRequest = new Map();
const server = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  const parsed = JSON.parse(body);
  const agent = /background mini-agent named (bench-\d+)/.exec(body)?.[1] ?? "?";
  if (!firstRequest.has(agent)) firstRequest.set(agent, performance.now());
  const turn = parsed.messages.filter((message) => message.role === "tool").length;
  requests.push({ agent, bytes: body.length, system: JSON.stringify(parsed.messages.find((m) => m.role === "system")?.content ?? "").length,
    tools: parsed.tools?.length ?? 0, turn,
    first: turn === 0 ? `${textOf(parsed.messages.find((m) => m.role === "system"))}\n${textOf(parsed.messages.find((m) => m.role === "user"))}` : undefined });
  await sleep(LATENCY_MS);
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  const chunk = (delta, finish_reason = null, usage) => `data: ${JSON.stringify({
    id: "bench", object: "chat.completion.chunk", created: 1, model: parsed.model,
    choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}),
  })}\n\n`;
  if (turn < TURNS) {
    // A short preamble, then one tool call, like a model narrating its next read.
    for (let i = 0; i < 20; i++) { response.write(chunk({ role: "assistant", content: `step ${turn} word${i} ` })); if (DELTA_MS) await sleep(DELTA_MS); }
    response.write(chunk({ tool_calls: [{ index: 0, id: `call-${turn}`, type: "function",
      function: { name: "read", arguments: JSON.stringify({ path: join(repo, `module${turn % 4}.ts`) }) } }] }));
    response.write(chunk({}, "tool_calls", { prompt_tokens: 1000, completion_tokens: 40, total_tokens: 1040 }));
  } else {
    for (let i = 0; i < DELTAS; i++) {
      response.write(chunk({ role: "assistant", content: `${i % 25 === 24 ? "\n" : ""}finding${i} ` }));
      if (DELTA_MS) await sleep(DELTA_MS);
    }
    response.write(chunk({ content: "\nConfidence: high" }));
    response.write(chunk({}, "stop", { prompt_tokens: 1000, completion_tokens: DELTAS, total_tokens: 1000 + DELTAS }));
  }
  response.end("data: [DONE]\n\n");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

// MODEL=provider/id runs a real model instead (costs usage). Only that provider's credential is
// copied, into the temporary directory, which is deleted afterwards. REPO=<path> picks the checkout.
const LIVE = process.env.MODEL;
if (LIVE) {
  const provider = LIVE.split("/")[0];
  const auth = JSON.parse(readFileSync(join(realAgentDir, "auth.json"), "utf8"));
  const credential = auth[provider];
  // Children read credentials from the agent directory, so the one credential is copied into the
  // temporary one. An OAuth token close to expiry is refused, because refreshing a copy could rotate
  // the user's stored refresh token.
  if (!credential) throw new Error(`No credential for ${provider}`);
  if (credential.type === "oauth" && !(credential.expires - Date.now() > 2 * 3600_000)) throw new Error(`${provider} token expires soon; log in with Pi first`);
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ [provider]: credential }), { mode: 0o600 });
  if (existsSync(join(realAgentDir, "models-store.json"))) copyFileSync(join(realAgentDir, "models-store.json"), join(agentDir, "models-store.json"));
  delete process.env.PI_OFFLINE;
}
const runtime = LIVE ? await core.ModelRuntime.create() : await core.ModelRuntime.create({ modelsPath: null, authPath: join(temporary, "auth.json"),
  modelsStorePath: join(temporary, "models-store.json"), refreshOnCreate: false });
if (!LIVE) runtime.registerProvider("bench", { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "test",
  models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000, maxTokens: 8000 }] });
const model = LIVE ? runtime.getModel(LIVE.split("/")[0], LIVE.split("/").slice(1).join("/")) : runtime.getModel("bench", "fixture");
if (!model) throw new Error(`Unknown model ${LIVE}`);

let skills = [];
if (process.env.SKILLS === "real") {
  const loader = new core.DefaultResourceLoader({ cwd: repo, agentDir: realAgentDir, settingsManager: core.SettingsManager.inMemory({}),
    noExtensions: true, noPromptTemplates: true, noThemes: true });
  await loader.reload();
  skills = loader.getSkills().skills;
}

const handlers = new Map();
const tools = new Map();
let widgetSets = 0;
let widgetRenders = 0;
let renderMs = 0;
const widgets = new Map();
const reports = [];
extension.default({
  registerTool: (tool) => tools.set(tool.name, tool), getActiveTools: () => [...tools.keys()],
  getSettings: () => ({ retry: { enabled: false }, compaction: { enabled: false } }),
  sendUserMessage: () => {}, on: (name, handler) => handlers.set(name, handler),
  registerCommand: () => {}, registerShortcut: () => {}, registerMessageRenderer: () => {}, sendMessage: (message) => reports.push({ ...message, at: performance.now() }),
});
handlers.get("before_agent_start")?.({ systemPromptOptions: { skills } });
const theme = { fg: (_color, text) => text };
// TUI=1 drives Pi's real main-screen TUI over a fake terminal with a long transcript (HISTORY
// messages), wiring widgets the way Pi's interactive mode does, and counts the frames it draws.
// Otherwise each update renders every set widget once.
let tui = { terminal: { rows: 40 }, requestRender: () => {} };
let frames = 0;
let frameMs = 0;
let terminalBytes = 0;
let widgetContainer;
if (process.env.TUI) {
  const tuiModule = await import(pathToFileURL(dependencyPath("@earendil-works/pi-tui")));
  const terminal = { start() {}, stop() {}, async drainInput() {}, write(data) { terminalBytes += data.length; }, columns: 120, rows: 40,
    kittyProtocolActive: false, moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {},
    setTitle() {}, setProgress() {}, setProgramStatus() {} };
  const screen = new tuiModule.TuiMainScreen(terminal);
  const history = new tuiModule.Container();
  for (let i = 0; i < Number(process.env.HISTORY || 300); i++) {
    history.addChild(new tuiModule.Text(Array.from({ length: 12 }, (_, line) => `message ${i} line ${line}: ${"lorem ipsum dolor sit amet ".repeat(4)}`).join("\n"), 1, 0));
  }
  widgetContainer = new tuiModule.Container();
  screen.addChild(history);
  screen.addChild(widgetContainer);
  screen.addChild(new tuiModule.Text("> editor", 1, 0));
  const doRender = screen.doRender.bind(screen);
  screen.doRender = () => { const t = performance.now(); doRender(); frameMs += performance.now() - t; frames++; };
  screen.start();
  // The first frame writes the whole transcript; measure only what the agents cause.
  await sleep(200);
  frames = 0; frameMs = 0; terminalBytes = 0;
  tui = screen;
  tui.spacer = new tuiModule.Spacer(1);
}
const renderAll = () => {
  if (widgetContainer) {
    // Pi's setExtensionWidget: rebuild the widget container, then request a render.
    widgetContainer.clear();
    if (widgets.size) widgetContainer.addChild(tui.spacer);
    for (const component of widgets.values()) widgetContainer.addChild(component);
    tui.requestRender();
    return;
  }
  const started = performance.now();
  for (const component of widgets.values()) { component.render(120); widgetRenders++; }
  renderMs += performance.now() - started;
};
const context = {
  mode: "tui", model, cwd: repo, modelRegistry: new core.ModelRegistry(runtime), sessionManager: core.SessionManager.inMemory(repo),
  thinkingLevel: process.env.THINKING || "off", getSystemPromptOptions: () => ({ cwd: repo, skills }),
  ui: {
    notify: () => {}, setStatus: () => {}, confirm: async () => true,
    setWidget: (key, factory) => {
      widgetSets++;
      if (factory) widgets.set(key, factory(tui, theme)); else widgets.delete(key);
      renderAll();
    },
  },
};

// Startup is launch to an agent's first model request; record it from outgoing requests too, for live models.
const realFetch = globalThis.fetch;
const liveRequests = [];
globalThis.fetch = (input, init) => {
  const body = typeof init?.body === "string" ? init.body : "";
  const agent = /background mini-agent named (bench-\d+)/.exec(body)?.[1];
  if (agent) { if (!firstRequest.has(agent)) firstRequest.set(agent, performance.now()); liveRequests.push({ agent, bytes: body.length }); }
  return realFetch(input, init);
};
const lag = monitorEventLoopDelay({ resolution: 5 });
const cpuStart = process.cpuUsage();
lag.enable();
const started = performance.now();
const call = async (params) => JSON.parse((await tools.get("mini_agents").execute("bench", params, undefined, undefined, context)).content[0].text);
const LIVE_PURPOSES = [
  "Review the core/ TypeScript modules for correctness bugs and error-path defects. Report at most five confirmed findings with file:line.",
  "Review the module structure and public interfaces of this repository for design problems. Report at most five findings with file:line.",
  "Review the tests/ directory for missing coverage of important behaviour in core/. Report at most five gaps with file:line.",
];
const purpose = (i) => LIVE ? LIVE_PURPOSES[i % LIVE_PURPOSES.length] : `Review module${i % 4}.ts for defects`;
const launched = await call({ action: "start", agents: Array.from({ length: AGENTS }, (_, i) => ({ name: `bench-${i + 1}`, purpose: purpose(i), readOnly: true, ...(LIVE ? { model: LIVE } : {}),
  ...(process.env.AGENT_THINKING ? { thinking: process.env.AGENT_THINKING } : {}) })),
  ...(process.env.SHARED ? { shared: { files: Array.from({ length: 4 }, (_, file) => `module${file}.ts`) } } : {}) });
const ids = launched.map((run) => run.id);
const result = await call({ action: "wait", ids, timeoutSeconds: 1800 });
const wall = performance.now() - started;
lag.disable();
const cpu = process.cpuUsage(cpuStart);
await handlers.get("session_shutdown")?.();
if (process.env.TUI) tui.stop();
server.closeAllConnections();
server.close();

// Tool-call statistics from each run's log: calls, reads, and reads repeating an earlier identical call.
const runsDir = join(agentDir, "mini-agents-runs");
const logStats = existsSync(runsDir) ? readdirSync(runsDir).map((dir) => {
  const log = existsSync(join(runsDir, dir, "agent.log")) ? readFileSync(join(runsDir, dir, "agent.log"), "utf8").split("\n") : [];
  const calls = log.filter((line) => line.startsWith("→ "));
  const reads = calls.filter((line) => line.startsWith("→ read "));
  return { calls: calls.length, reads: reads.length, duplicateReads: reads.length - new Set(reads).size };
}) : [];
const byAgent = Object.groupBy(requests, (r) => r.agent);
const firstBytes = requests.filter((r) => r.turn === 0);
const [one, two] = Object.values(byAgent).map((list) => list.find((r) => r.turn === 0)?.first ?? "");
let sharedPrefix = 0;
while (two && sharedPrefix < one.length && one[sharedPrefix] === two[sharedPrefix]) sharedPrefix++;
const uncached = Object.values(byAgent).reduce((sum, list, agent) => sum + list.reduce((own, r, i) =>
  own + (i ? r.bytes - list[i - 1].bytes : agent ? r.bytes - sharedPrefix : r.bytes), 0), 0);
const out = {
  config: LIVE ? { model: LIVE, AGENTS, thinking: process.env.AGENT_THINKING || process.env.THINKING || "off", skills: skills.length }
    : { AGENTS, TURNS, DELTAS, DELTA_MS, LATENCY_MS, skills: skills.length, shared: !!process.env.SHARED },
  outcome: result.outcome, states: result.agents.map((a) => a.state),
  wallMs: Math.round(wall),
  startupMs: [...firstRequest.values()].map((t) => Math.round(t - started)),
  ...(LIVE ? { liveRequests: liveRequests.length, liveRequestBytes: liveRequests.reduce((sum, r) => sum + r.bytes, 0),
    errors: result.agents.filter((a) => a.state !== "done").map((a) => a.summary) } : {}),
  requests: requests.length, requestsPerAgent: Object.values(byAgent).map((list) => list.length),
  firstRequestBytes: Math.round(firstBytes.reduce((s, r) => s + r.bytes, 0) / Math.max(1, firstBytes.length)),
  systemPromptChars: firstBytes[0]?.system, toolsOffered: firstBytes[0]?.tools,
  firstPromptChars: one?.length, sharedPrefixChars: sharedPrefix,
  totalRequestBytes: requests.reduce((s, r) => s + r.bytes, 0), uncachedRequestBytes: uncached,
  widgetSets, widgetRenders, widgetRenderMs: Math.round(renderMs),
  ...(process.env.TUI ? { frames, framesPerSecond: +(frames / (wall / 1000)).toFixed(1), frameMs: Math.round(frameMs), terminalKB: Math.round(terminalBytes / 1024), fullRedraws: tui.fullRedraws } : {}),
  cpuMs: Math.round((cpu.user + cpu.system) / 1000),
  lagMs: { mean: +(lag.mean / 1e6).toFixed(2), p50: +(lag.percentile(50) / 1e6).toFixed(2), p99: +(lag.percentile(99) / 1e6).toFixed(2), max: +(lag.max / 1e6).toFixed(2) },
  agentMs: reports.filter((r) => r.customType === "mini-agents-results").map((r) => Math.round(r.at - started)), tokens: result.agents.map((a) => a.tokens), cost: result.agents.map((a) => a.cost), models: [...new Set(result.agents.map((a) => a.model))], confidence: result.agents.map((a) => a.confidence),
  logStats,
  summaryChars: result.agents.map((a) => a.summary?.length ?? 0),
  waitResultChars: JSON.stringify(result).length,
};
console.log(JSON.stringify(out, null, process.env.PRETTY ? 2 : 0));
rmSync(temporary, { recursive: true, force: true });
process.exit(0);
