import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { getEventListeners } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, mock, test } from "node:test";
import { pathToFileURL } from "node:url";

// Standalone Pi binaries do not contain importable SDK files. Point PI_PACKAGE_DIR
// at an npm SDK installation when testing alongside a standalone binary.
const binary = process.env.PI_BIN || (process.env.PATH || "").split(":")
  .map((directory) => join(directory, "pi")).find(existsSync);
if (!process.env.PI_PACKAGE_DIR && !binary) throw new Error("Set PI_PACKAGE_DIR to Pi's npm package or PI_BIN to its CLI.");
let host = process.env.PI_PACKAGE_DIR || dirname(realpathSync(binary));
while (!existsSync(join(host, "dist/index.js"))) {
  const parent = dirname(host);
  if (parent === host) throw new Error("Cannot locate Pi's SDK. Set PI_PACKAGE_DIR to an npm installation of @earendil-works/pi-coding-agent.");
  host = parent;
}
const temporary = mkdtempSync(join(tmpdir(), "mini-agents-test-"));
after(() => rmSync(temporary, { recursive: true, force: true }));
const corePath = join(host, "dist/index.js");
const core = await import(pathToFileURL(corePath));
const requirePi = createRequire(join(host, "package.json"));
// Resolve from Pi's dependency search paths, including npm's hoisted layout.
const dependencyPath = (name) => {
  const path = requirePi.resolve.paths(name).map((base) => join(base, name, "dist/index.js")).find(existsSync);
  if (!path) throw new Error(`Cannot locate Pi dependency ${name}`);
  return path;
};
const { createJiti } = requirePi("jiti");
const jiti = createJiti(import.meta.url, { moduleCache: false, alias: {
  typebox: requirePi.resolve("typebox"),
  "@earendil-works/pi-coding-agent": corePath,
  "@earendil-works/pi-ai": dependencyPath("@earendil-works/pi-ai"),
  "@earendil-works/pi-tui": dependencyPath("@earendil-works/pi-tui"),
} });
const extension = await jiti.import(new URL("../index.ts", import.meta.url).pathname);

/** Create a private fixture folder for one test. */
function fixture() { return mkdtempSync(join(temporary, "case-")); }

/**
 * Serve a deterministic streaming model without paid API calls. `ladder` adds three priced reasoning
 * models (lite < pro < max). `fail` lists model IDs that return HTTP 400, and `confidence` maps a
 * model ID to the `Confidence:` line it ends with. `failAfter` maps a model ID to how many requests it
 * serves before it starts failing. A purpose containing `GATE-<name>` holds its
 * response until `open("<name>")`, so tests can control finishing order. With `writes`, a user message
 * containing `WRITE-<word>` gets a `write` of `<word>` to shared.txt.
 */
async function modelServer(mode = "success", { extraModel = false, ladder = false, fail = [], failAfter = {}, confidence = {}, outputPrice = 0, toolOnly = [], hangs = [], failStatus = 400, writes = false } = {}) {
  const requests = [];
  const gates = new Map();
  const gate = (name) => {
    if (!gates.has(name)) {
      let open;
      const promise = new Promise((resolve) => { open = resolve; });
      gates.set(name, { promise, open });
    }
    return gates.get(name);
  };
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body);
    requests.push(parsed);
    const gated = /GATE-([\w-]+)/.exec(body);
    if (gated) await gate(gated[1]).promise;
    // `partial`: the first response has text and a tool call, then every later response hangs.
    if (mode === "hang" || hangs.includes(parsed.model) || (mode === "partial" && requests.length > 1)) return;
    const served = requests.filter((request) => request.model === parsed.model).length;
    const worn = failAfter[parsed.model] !== undefined && served > failAfter[parsed.model];
    if (mode === "error" || fail.includes(parsed.model) || worn) {
      response.writeHead(failStatus);
      response.end(failStatus === 429 ? JSON.stringify({ error: { message: "Rate limit exceeded: usage limit reached" } }) : "fixture failure");
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = (delta, finish_reason = null, usage) => `data: ${JSON.stringify({
      id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture",
      choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}),
    })}\n\n`;
    if (mode === "partial" && requests.length === 1) {
      response.write(chunk({ role: "assistant", content: "Partial finding.", tool_calls: [{ index: 0, id: "partial-ls", type: "function",
        function: { name: "ls", arguments: "{}" } }] }));
      response.write(chunk({}, "tool_calls", { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 }));
    } else if (mode === "external" && requests.length === 1) {
      response.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "external-call", type: "function",
        function: { name: "fixture_mcp", arguments: "{}" } }] }));
      response.write(chunk({}, "tool_calls"));
    } else if ((mode === "write" && requests.length === 1) || (mode === "question-write" && requests.length === 2)) {
      response.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "write-file", type: "function",
        function: { name: "write", arguments: JSON.stringify({ path: "implemented.txt", content: "implemented\n" }) } }] }));
      response.write(chunk({}, "tool_calls"));
    } else if ((mode === "question" || mode === "question-write") && requests.length === 1) {
      response.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "ask-user", type: "function",
        function: { name: "ask_user", arguments: JSON.stringify({ question: "Which file should I change?" }) } }] }));
      response.write(chunk({}, "tool_calls"));
    } else if (mode === "reread" && requests.length <= 2) {
      // The same read twice, then the default answer.
      response.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: `read-${requests.length}`, type: "function",
        function: { name: "read", arguments: JSON.stringify({ path: "notes.txt" }) } }] }));
      response.write(chunk({}, "tool_calls"));
    } else if (mode === "web" && requests.length === 1 && requests[0].tools.some((tool) => tool.function.name === "web_enable")) {
      response.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "enable-web", type: "function",
        function: { name: "web_enable", arguments: "{}" } }] }));
      response.write(chunk({}, "tool_calls"));
    } else if (writes && parsed.messages.at(-1).role === "user" && /WRITE-(\w+)/.test(JSON.stringify(parsed.messages.at(-1).content))) {
      const word = /WRITE-(\w+)/.exec(JSON.stringify(parsed.messages.at(-1).content))[1];
      response.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: `write-${word}`, type: "function",
        function: { name: "write", arguments: JSON.stringify({ path: "shared.txt", content: `${word}\n` }) } }] }));
      response.write(chunk({}, "tool_calls"));
    } else if (toolOnly.includes(parsed.model)) {
      // A response with a tool call and no text, so it has usage but no answer.
      response.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "tool-only", type: "function",
        function: { name: "ls", arguments: "{}" } }] }));
      response.write(chunk({}, "tool_calls", { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 }));
    } else {
      const verdict = confidence[parsed.model];
      response.write(chunk({ role: "assistant", content: verdict ? `No actionable findings.\nConfidence: ${verdict}` : "No actionable findings." }));
      // Reported usage: 1000 prompt + 50 completion tokens per text response.
      response.write(chunk({}, mode === "length" ? "length" : "stop", { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 }));
    }
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const directory = fixture();
  const runtime = await core.ModelRuntime.create({
    modelsPath: null, authPath: join(directory, "auth.json"),
    modelsStorePath: join(directory, "models-store.json"), refreshOnCreate: false,
  });
  runtime.registerProvider("mini-fixture", {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "test",
    models: [{
      id: "fixture", name: "Fixture", reasoning: false, input: ["text"],
      cost: { input: 0, output: outputPrice, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 1000,
    // With a priced sibling, the free fixture is a free tier that routing skips.
    }, ...(extraModel ? [{
      id: "fixture-pro", name: "Fixture Pro", reasoning: true, input: ["text"],
      cost: { input: 1, output: 5, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 1000,
    }] : []), ...(ladder ? ["fixture-lite", "fixture-pro", "fixture-max"].map((id, rank) => ({
      id, name: id, reasoning: true, input: ["text"],
      cost: { input: rank + 1, output: 2 * (rank + 1), cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 1000,
    })) : [])],
  });
  return { runtime, model: runtime.getModel("mini-fixture", "fixture"), requests, open: (name) => gate(name).open(),
    close: async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); } };
}

/** Wait for observable background work, failing rather than hanging a test. */
async function waitFor(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "Background work did not finish within five seconds");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Capture command and widget behavior without taking ownership of a terminal. */
function commandHarness(service, options = {}) {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const realAgentDir = core.getAgentDir();
  const agentDir = fixture();
  symlinkSync(join(realAgentDir, "npm"), join(agentDir, "npm"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const commands = new Map();
  const shortcuts = new Map();
  const renderers = new Map();
  const overlayKeys = [];
  const inputs = [];
  const inputAnswer = options.inputAnswer ?? "Follow-up from dashboard";
  const events = new Map();
  const reports = [];
  const questions = [];
  const notifications = [];
  const widgets = [];
  const registeredTools = new Map();
  const startupMessages = [];
  const parentCalls = [];
  let parent;
  let bootstrap;
  let permissionCommand;
  extension.default({
    registerTool: (tool) => registeredTools.set(tool.name, tool),
    getActiveTools: () => [...registeredTools.keys()],
    getSettings: () => ({ retry: { enabled: false }, compaction: { enabled: false } }),
    sendUserMessage: (message) => {
      startupMessages.push(message);
      if (options.manualStartup) return;
      bootstrap = (async () => {
        const loader = new core.DefaultResourceLoader({
          cwd: context.cwd, agentDir, settingsManager: core.SettingsManager.inMemory({}),
          noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
          systemPromptOverride: () => "Parent effective instructions: preserve unrelated changes.",
          additionalExtensionPaths: [new URL("../../permission-gate/index.ts", import.meta.url).pathname],
          extensionFactories: [(pi) => {
            pi.on("tool_call", (event) => {
              parentCalls.push(event.toolName);
            });
            pi.on("tool_result", (event) => {
              if (event.toolName === "fixture_mcp") return { content: [{ type: "text", text: "filtered by parent hook" }] };
            });
          }],
        });
        await loader.reload();
        assert.deepEqual(loader.getExtensions().errors, []);
        permissionCommand = loader.getExtensions().extensions.find((item) => item.commands.has("permissions")).commands.get("permissions");
        await permissionCommand.handler("fullAuto", context);
        ({ session: parent } = await core.createAgentSession({ cwd: context.cwd, model: service.model,
          modelRuntime: service.runtime, resourceLoader: loader, sessionManager: core.SessionManager.inMemory(context.cwd),
          tools: ["read", "grep", "find", "ls", "bash", "edit", "write", "fixture_mcp"],
          customTools: [core.defineTool({ name: "fixture_mcp", label: "Fixture MCP", description: "External fixture capability",
            parameters: { type: "object", properties: {}, additionalProperties: false },
            execute: async () => ({ content: [{ type: "text", text: "external result" }], details: undefined }) })],
        }));
        await parent.bindExtensions({ mode: "print" });
        parent.sessionManager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Starting authorized implementation" }],
          api: "openai-completions", provider: service.model.provider, model: service.model.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.now() });
        parent.refreshContext();
        const token = JSON.parse(message.match(/with token ("[^"]+")/)[1]);
        await registeredTools.get("mini_agents").execute("bootstrap", { action: "start", token }, undefined, undefined,
          parent.extensionRunner.createToolContext("bootstrap", undefined));
      })().catch((error) => notifications.push({ message: String(error), level: "error" }));
    },
    on: (name, handler) => events.set(name, handler), registerCommand: (name, command) => commands.set(name, command),
    registerShortcut: (key, shortcut) => shortcuts.set(key, shortcut),
    registerMessageRenderer: (type, renderer) => renderers.set(type, renderer),
    sendMessage: (message, options) => { (message.customType === "mini-agents-question" ? questions : reports).push(message); assert.equal(options.triggerTurn, false); },
  });
  const context = {
    mode: "tui", model: service.model, cwd: fixture(), modelRegistry: new core.ModelRegistry(service.runtime),
    sessionManager: core.SessionManager.inMemory("/tmp"),
    getSystemPromptOptions: () => ({ cwd: context.cwd, skills: [] }),
    ui: {
      notify: (message, level) => notifications.push({ message, level }),
      confirm: async () => true,
      setStatus: () => {},
      select: async () => "All",
      input: async (title, placeholder) => { inputs.push({ title, placeholder }); return inputAnswer; },
      setWidget: (_key, factory) => {
        widgets.push(factory);
        if (!factory) return;
        const component = factory({}, { fg: (_color, text) => text });
        assert.equal(component.handleInput, undefined, "Progress must not capture keyboard input");
      },
      custom: async (factory, options) => {
        if (options?.overlay) {
          const keys = overlayKeys.shift() ?? ["\x1b"];
          let closed = false;
          let result;
          const component = factory({ requestRender: () => {}, terminal: { rows: 20 } }, { fg: (_color, text) => text }, {},
            (value) => { closed = true; result = value; });
          for (const key of keys) { if (closed) break; component.handleInput(key); }
          component.dispose();
          assert.ok(closed, "The overlay must close with a key");
          return result;
        }
        throw new Error("Unexpected menu in the harness");
      },
    },
  };
  return { commands, shortcuts, renderers, overlayKeys, inputs, events, context, reports, questions, notifications, widgets, agentDir,
    registeredTools, startupMessages, parentCalls,
    get parent() { return parent; },
    setPermissionMode: (mode) => permissionCommand.handler(mode, context),
    async close() {
      await events.get("session_shutdown")();
      await bootstrap;
      parent?.dispose();
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      await service.close();
    } };
}








const command = (h, args, ctx = h.context) => h.commands.get("mini-agents").handler(args, ctx);
async function manage(h, params, ctx = h.context) {
  const result = await h.registeredTools.get("mini_agents").execute("manage", params, undefined, undefined, ctx);
  return JSON.parse(result.content[0].text);
}

test("one generic command and a model-only management tool load through Pi", async () => {
  const loader = new core.DefaultResourceLoader({
    cwd: fixture(), agentDir: core.getAgentDir(), settingsManager: core.SettingsManager.inMemory({}),
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    additionalExtensionPaths: [new URL("../index.ts", import.meta.url).pathname],
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  assert.deepEqual([...loaded.extensions[0].commands.keys()], ["mini-agents"]);
  assert.equal(loaded.extensions[0].tools.get("mini_agents").definition.exposure, "model-only");
});

test("agent-created children appear in shared UI, retain status and accept follow-ups", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    const run = await manage(h, { action: "start", name: "coverage", purpose: "Inspect parser tests" });
    assert.equal(run.id, 1);
    assert.equal(run.options.readOnly, true);
    assert.ok(h.widgets.some(Boolean));
    await waitFor(() => h.reports.length === 1);
    const names = service.requests[0].tools.map((tool) => tool.function.name);
    for (const name of ["read", "git_changes", "github_data", "ask_user"]) assert.ok(names.includes(name), name);
    for (const name of ["write", "edit", "bash", "mini_agents"]) assert.ok(!names.includes(name), name);
    assert.match(JSON.stringify(service.requests[0]), /coverage.*Purpose: Inspect parser tests/s);
    assert.match(JSON.stringify(service.requests[0]), new RegExp(`Launch directory: ${h.context.cwd}`));
    const status = await manage(h, { action: "status", id: 1 });
    assert.equal(status.state, "done");
    assert.match(status.summary, /No actionable findings/);
    assert.ok(existsSync(status.reportPath));
    await manage(h, { action: "message", id: 1, message: "Now focus on sad paths" });
    await waitFor(() => h.reports.length === 2);
    const history = JSON.stringify(service.requests.at(-1).messages);
    assert.match(history, /Inspect parser tests/);
    assert.match(history, /Now focus on sad paths/);
    assert.equal((await manage(h, { action: "list" })).length, 1);
    await command(h, "stop 1");
    await assert.rejects(manage(h, { action: "message", id: 1, message: "Restart" }), /closed/);
  } finally { await h.close(); }
});

test("questions notify parent and user, then resume through either control path", async () => {
  for (const reply of ["tool", "command"]) {
    const service = await modelServer("question");
    const h = commandHarness(service);
    try {
      await manage(h, { action: "start", name: "clarify", purpose: "Ask a question" });
      await waitFor(() => h.questions.length === 1);
      const status = await manage(h, { action: "status", id: 1 });
      assert.match(status.question, /Which file/);
      if (reply === "tool") await manage(h, { action: "message", id: 1, message: "src/main.ts" });
      else await command(h, "reply 1 src/main.ts");
      await waitFor(() => h.reports.length === 1);
      assert.match(JSON.stringify(service.requests.at(-1).messages), /src\/main.ts/);
      assert.equal((await manage(h, { action: "status", id: 1 })).question, undefined);
    } finally { await h.close(); }
  }
});

test("writable manual startup proxies checked tools, inherits instructions and excludes delegation", async () => {
  const service = await modelServer("write");
  const h = commandHarness(service);
  try {
    await command(h, "--write builder: Write implemented.txt");
    await waitFor(() => h.reports.length === 1);
    assert.equal(readFileSync(join(h.context.cwd, "implemented.txt"), "utf8"), "implemented\n");
    assert.ok(h.parentCalls.includes("write"));
    assert.match(JSON.stringify(service.requests[0]), /Parent effective instructions/);
    assert.ok(!service.requests[0].tools.some((tool) => tool.function.name === "mini_agents"));
    assert.equal(h.startupMessages.length, 1);
  } finally { await h.close(); }
});

test("model directly starts writable children with the same checked parent executor", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    await command(h, "--write bootstrap: Prepare parent executor");
    await waitFor(() => h.reports.length === 1);
    const parentContext = h.parent.extensionRunner.createToolContext("direct", undefined);
    const run = await manage(h, { action: "start", name: "direct", purpose: "Read through parent", readOnly: false, tools: ["read", "fixture_mcp"] }, parentContext);
    await waitFor(() => h.reports.length === 2);
    assert.equal(run.id, 2);
    const names = service.requests.at(-1).tools.map((tool) => tool.function.name);
    assert.ok(names.includes("fixture_mcp"));
    assert.ok(!names.includes("write"));
    assert.equal(h.startupMessages.length, 1, "Direct model startup needs no token round trip");
  } finally { await h.close(); }
});

test("live parent permission changes apply after a child question", async () => {
  const service = await modelServer("question-write");
  const h = commandHarness(service);
  try {
    await command(h, "--write builder: Ask then write");
    await waitFor(() => h.questions.length === 1);
    await h.setPermissionMode("plan");
    await command(h, "reply 1 proceed");
    await waitFor(() => h.reports.length === 1);
    assert.equal(existsSync(join(h.context.cwd, "implemented.txt")), false);
    assert.match(JSON.stringify(service.requests.at(-1).messages), /Plan mode: only \.md files can be written/);
  } finally { await h.close(); }
});

test("queued startup tokens are visible and single-use, and die on stop or shutdown", async () => {
  {
  const service = await modelServer();
  const h = commandHarness(service, { manualStartup: true });
  try {
    await command(h, "--write writer: Update a file");
    assert.equal((await manage(h, { action: "list" }))[0].state, "starting");
    await command(h, "--write another: Update another file");
    assert.match(h.notifications.at(-1).message, /already active/);
    const token = JSON.parse(h.startupMessages[0].match(/with token ("[^"]+")/)[1]);
    await command(h, "stop 1");
    await waitFor(() => h.reports.length === 1);
    await assert.rejects(manage(h, { action: "start", token }), /No authorized/);
    assert.equal(service.requests.length, 0);
  } finally { await h.close(); }
  }
  {
  const service = await modelServer();
  const h = commandHarness(service, { manualStartup: true });
  try {
    await command(h, "--write writer: Wait for startup");
    const token = JSON.parse(h.startupMessages[0].match(/with token ("[^"]+")/)[1]);
    await h.events.get("session_shutdown")();
    assert.equal(h.reports.length, 0);
    await assert.rejects(manage(h, { action: "start", token }), /closed/);
  } finally { await h.close(); }
  }
});


test("declined write confirmation or disabled tool starts no child", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    h.context.ui.confirm = async () => false;
    await command(h, "--write writer: Update");
    assert.equal(h.startupMessages.length, 0);
    h.registeredTools.delete("mini_agents");
    await command(h, "--write writer: Update");
    assert.match(h.notifications.at(-1).message, /Enable mini_agents/);
    assert.equal(service.requests.length, 0);
  } finally { await h.close(); }
});

test("invalid management requests fail without starting children", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    await assert.rejects(manage(h, { action: "start", name: "missing" }), /name and purpose/);
    await assert.rejects(manage(h, { action: "status", id: 99 }), /Unknown/);
    await assert.rejects(manage(h, { action: "start", name: "bad", purpose: "Read", model: "missing/model" }), /unavailable/);
    await assert.rejects(manage(h, { action: "start", name: "bad", purpose: "Read", tools: ["write"] }), /requires readOnly/);
    await assert.rejects(manage(h, { action: "start", token: "invented" }), /No authorized/);
    assert.equal(service.requests.length, 0);
  } finally { await h.close(); }
});

test("writable jobs fail closed for missing or wrong-directory executors", async () => {
  const service = await modelServer();
  try {
    for (const parent of [undefined, { cwd: "/elsewhere" }]) {
      const job = extension.makeJob("writer", "Write");
      await extension.runJob(job, { readOnly: false }, "Write", fixture(), service.model, service.runtime,
        new AbortController().signal, () => {}, { parent });
      assert.equal(job.state, "failed");
      assert.match(job.activity, /checked tool executor|not in the launch directory/);
    }
    assert.equal(service.requests.length, 0);
  } finally { await service.close(); }
});

test("model errors and truncated responses preserve failed state and partial output", async () => {
  for (const mode of ["error", "length"]) {
    const service = await modelServer(mode);
    const h = commandHarness(service);
    try {
      await manage(h, { action: "start", name: mode, purpose: "Inspect" });
      await waitFor(() => h.reports.length === 1);
      const status = await manage(h, { action: "status", id: 1 });
      assert.equal(status.state, "failed");
      if (mode === "length") assert.match(status.summary, /No actionable findings/);
    } finally { await h.close(); }
  }
});

test("a failed report write omits the stale reportPath", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", name: "storage-fail", purpose: "Inspect" });
    await waitFor(() => h.reports.length === 1);
    const initial = await manage(h, { action: "status", id: 1 });
    const reportPath = initial.reportPath;
    assert.ok(reportPath);
    rmSync(dirname(reportPath), { recursive: true, force: true });

    await manage(h, { action: "message", id: 1, message: "Retry with storage unavailable" });
    await waitFor(() => h.notifications.some((note) => note.message.startsWith("Mini-agent #1:")));
    const status = await manage(h, { action: "status", id: 1 });
    assert.equal(status.state, "failed");
    assert.equal(status.reportPath, undefined);
    assert.equal(existsSync(reportPath), false);
  } finally { await h.close(); }
});

test("run timeout includes time waiting for a user reply", async () => {
  process.env.MINI_AGENTS_RUN_LIMIT_MS = "150";
  const h = commandHarness(await modelServer("question"));
  try {
    await manage(h, { action: "start", name: "wait", purpose: "Ask" });
    await waitFor(() => h.reports.length === 1);
    assert.match(h.reports[0].content, /cancelled.*Stopped after the 150 ms run time limit/s);
    assert.equal((await manage(h, { action: "status", id: 1 })).question, undefined);
  } finally { delete process.env.MINI_AGENTS_RUN_LIMIT_MS; await h.close(); }
});

test("generic model setting preserves old defaults and validates malformed files", () => {
  const path = join(fixture(), "defaults.json");
  writeFileSync(path, JSON.stringify({ reviewers: "old/model" }));
  extension.saveDefault(path, "custom/team/model");
  assert.deepEqual(extension.readDefaults(path), { model: "custom/team/model" });
  assert.equal(JSON.parse(readFileSync(path, "utf8")).reviewers, "old/model");
  for (const invalid of ["{", "[]", "null", '{"model":42}', '{"model":"missing-provider"}']) {
    writeFileSync(path, invalid);
    assert.throws(() => extension.saveDefault(path, "provider/model"));
    assert.equal(readFileSync(path, "utf8"), invalid);
  }
});


test("a writer waiting for an answer holds its slot but read-only work can proceed", async () => {
  const service = await modelServer("question");
  const h = commandHarness(service);
  try {
    await command(h, "--write writer: Ask first");
    await waitFor(() => h.questions.length === 1);
    const parentContext = h.parent.extensionRunner.createToolContext("second", undefined);
    await assert.rejects(manage(h, { action: "start", name: "second", purpose: "Write", readOnly: false }, parentContext), /already active/);
    await manage(h, { action: "start", name: "reader", purpose: "Read" });
    await waitFor(() => h.reports.length === 1);
    await command(h, "stop 1");
    await waitFor(() => h.reports.length === 2);
    assert.equal((await manage(h, { action: "status", id: 1 })).state, "cancelled");
  } finally { await h.close(); }
});

test("question answers clear the pending slot before another message arrives", async () => {
  const job = extension.makeJob("clarify", "Ask");
  const controller = new AbortController();
  const answer = extension.waitForAnswer(job, "Which file?", controller.signal, undefined, () => {});
  const pending = job.question;
  await assert.rejects(extension.waitForAnswer(job, "Duplicate?", controller.signal, undefined, () => {}), /already waiting/);
  pending.answer("src/main.ts");
  assert.equal(job.question, undefined);
  assert.equal(await answer, "src/main.ts");
  const cancelled = extension.waitForAnswer(job, "Continue?", controller.signal, undefined, () => {});
  controller.abort();
  await assert.rejects(cancelled, /cancelled/);
  assert.equal(job.question, undefined);
});

test("model precedence: explicit model > saved default > purpose routing > parent model", async () => {
  const service = await modelServer("success", { extraModel: true });
  const h = commandHarness(service);
  const settingsPath = join(h.agentDir, "mini-agents-models.json");
  try {
    // Routing: the free fixture is skipped next to the priced one; the fast tier gets low thinking.
    const routed = await manage(h, { action: "start", name: "lookup", purpose: "list the files in src" });
    assert.equal(routed.model, "mini-fixture/fixture-pro");
    assert.equal(routed.tier, "fast");
    assert.equal(routed.thinking, "low");
    await waitFor(() => h.reports.length === 1);
    // An explicit model overrides routing.
    const explicit = await manage(h, { action: "start", name: "explicit", purpose: "list the files in src", model: "mini-fixture/fixture" });
    assert.equal(explicit.model, "mini-fixture/fixture");
    assert.equal(explicit.tier, undefined);
    await waitFor(() => h.reports.length === 2);
    // A saved default overrides routing.
    writeFileSync(settingsPath, JSON.stringify({ model: "mini-fixture/fixture" }));
    const saved = await manage(h, { action: "start", name: "saved", purpose: "debug the crash" });
    assert.equal(saved.model, "mini-fixture/fixture");
    assert.equal(saved.tier, undefined);
    await waitFor(() => h.reports.length === 3);
    // Routing off: the parent model.
    writeFileSync(settingsPath, JSON.stringify({ routing: false }));
    const parent = await manage(h, { action: "start", name: "parent", purpose: "debug the crash" });
    assert.equal(parent.model, "mini-fixture/fixture");
    assert.equal(parent.thinking, "medium");
    await waitFor(() => h.reports.length === 4);
  } finally { await h.close(); }
});

test("routing never blocks a start: a throw or no fitting model uses the parent model", async () => {
  // A throw: a catalog entry with a non-string id makes version parsing fail inside routing.
  const service = await modelServer("success", { extraModel: true });
  const h = commandHarness(service);
  const registry = h.context.modelRegistry;
  const listed = registry.getAvailable.bind(registry);
  registry.getAvailable = () => [...listed(), { provider: "broken", id: 42, reasoning: false, input: ["text"], contextWindow: 1e6, maxTokens: 1, cost: { input: 0, output: 0 } }];
  try {
    const thrown = await manage(h, { action: "start", name: "thrown", purpose: "list files" });
    assert.equal(thrown.model, "mini-fixture/fixture", "parent model after a routing error");
    assert.equal(thrown.tier, undefined);
    await waitFor(() => h.reports.length === 1);
    assert.equal((await manage(h, { action: "status", id: 1 })).state, "done");
  } finally { await h.close(); }

  // Nothing fits: every model is denied, so routing finds no pick.
  const denied = commandHarness(await modelServer("success", { extraModel: true }));
  try {
    writeFileSync(join(denied.agentDir, "mini-agents-models.json"), JSON.stringify({ deny: ["*"] }));
    const none = await manage(denied, { action: "start", name: "none", purpose: "debug the crash" });
    assert.equal(none.model, "mini-fixture/fixture");
    assert.equal(none.tier, undefined);
    await waitFor(() => denied.reports.length === 1);
  } finally { await denied.close(); }
});

test("an explicit Sonnet 5.5 request is refused before anything starts", async () => {
  const h = commandHarness(await modelServer("success", { extraModel: true }));
  try {
    // An explicit Sonnet 5.5 request is refused, in any spelling.
    const registry = h.context.modelRegistry;
    const listed = registry.getAvailable.bind(registry);
    const sonnet = { ...listed()[0], id: "claude-sonnet-5.5", name: "Claude Sonnet 5.5" };
    registry.getAvailable = () => [...listed(), sonnet];
    await assert.rejects(() => h.registeredTools.get("mini_agents").execute("manage", { action: "start", name: "s", purpose: "x", model: `${sonnet.provider}/claude-sonnet-5.5` }, undefined, undefined, h.context), /Sonnet 5\.5 is never used/);
  } finally { await h.close(); }
});

test("deny command lists blocks, reports matches, and edits only the deny list", async () => {
  const h = commandHarness(await modelServer("success", { extraModel: true }));
  const settingsPath = join(h.agentDir, "mini-agents-models.json");
  try {
    await command(h, "config deny");
    assert.match(h.notifications.at(-1).message, /Blocked: none\nAlways blocked: Sonnet 5\.5/);
    await command(h, "config deny add *-pro*");
    assert.match(h.notifications.at(-1).message, /Matches now: mini-fixture\/fixture-pro/);
    assert.deepEqual(extension.readSettings(settingsPath).deny, ["*-pro*"]);
    // Quotes are stripped, also from patterns saved with quotes earlier.
    await command(h, 'config deny add "*-lite*"');
    assert.deepEqual(extension.readSettings(settingsPath).deny, ["*-pro*", "*-lite*"]);
    writeFileSync(settingsPath, JSON.stringify({ deny: ['"*-pro*"'] }));
    assert.deepEqual(extension.readSettings(settingsPath).deny, ["*-pro*"]);
    await command(h, "config deny add *nothing*, *zzz* ");
    assert.deepEqual(extension.readSettings(settingsPath).deny, ["*-pro*", "*nothing*", "*zzz*"]);
    await command(h, "config deny remove *zzz* *absent*");
    assert.match(h.notifications.at(-1).message, /Not in saved blocks: \*absent\*/);
    assert.deepEqual(extension.readSettings(settingsPath).deny, ["*-pro*", "*nothing*"]);
    await command(h, "config deny bogus");
    assert.match(h.notifications.at(-1).message, /^Usage: \/mini-agents config deny/);
    await command(h, "config deny clear");
    assert.deepEqual(extension.readSettings(settingsPath).deny, []);
  } finally { await h.close(); }
});


test("config subcommands save one setting each, print the summary, and reject bad values without saving", async () => {
  const h = commandHarness(await modelServer("success", { extraModel: true }));
  const settingsPath = join(h.agentDir, "mini-agents-models.json");
  try {
    await command(h, "config budget max");
    assert.equal(h.notifications.at(-1).message, "routing on · budget max · free models off · thinking fast low, default medium, strong high · blocked 0");
    await command(h, "config routing off");
    await command(h, "config free on");
    await command(h, "config thinking strong xhigh");
    assert.equal(h.notifications.at(-1).message, "routing off · budget max · free models on · thinking fast low, default medium, strong xhigh · blocked 0");
    assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")), {
      routing: false, budget: "max", includeFree: true, thinking: { fast: "low", default: "medium", strong: "xhigh" },
    });
    const saved = readFileSync(settingsPath, "utf8");
    for (const bad of ["config budget huge", "config free maybe", "config thinking nope high", "config thinking fast turbo",
      "config limit maxCost 1", "config bogus", "config budget", "config routing maybe"]) {
      await command(h, bad);
      assert.equal(h.notifications.at(-1).level, "error", bad);
      assert.match(h.notifications.at(-1).message, /Usage: \/mini-agents config/, bad);
      assert.equal(readFileSync(settingsPath, "utf8"), saved, bad);
    }
  } finally { await h.close(); }
});

test("config commands never overwrite a settings file that cannot be parsed", async () => {
  const h = commandHarness(await modelServer());
  const settingsPath = join(h.agentDir, "mini-agents-models.json");
  try {
    writeFileSync(settingsPath, "{ broken");
    await command(h, "config routing on");
    assert.equal(h.notifications.at(-1).level, "error");
    assert.match(h.notifications.at(-1).message, /cannot be read/);
    await command(h, "config");
    assert.equal(h.notifications.at(-1).level, "error");
    assert.equal(readFileSync(settingsPath, "utf8"), "{ broken");
  } finally { await h.close(); }
});

test("usage counts only output tokens, summed over responses, and ignores missing or malformed fields", () => {
  const job = extension.makeJob("cost", "Measure");
  // Input and cache reads are large on every turn; they must not reach the token count.
  extension.addUsage(job, { input: 1000, output: 50, cacheRead: 200_000, cacheWrite: 10, cost: { total: 0.25 } });
  extension.addUsage(job, { input: 90_000, output: 25, cacheRead: 300_000, cost: { total: 0.5 } });
  extension.addUsage(job, { input: 5, output: "lots", cost: { total: 0.5 } });
  for (const usage of [undefined, null, "text", {}, { cost: { total: Number.NaN } }]) extension.addUsage(job, usage);
  assert.equal(job.tokens, 75);
  assert.equal(job.cost, 1.25);
  assert.deepEqual([0, Number.NaN].map(extension.formatCost), ["", ""], "zero or unknown cost is hidden");
});







test("dashboard s on a finished agent does nothing, so follow-up messages still work", async () => {
  const service = await modelServer("success");
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", name: "follow", purpose: "List the files" });
    await waitFor(() => h.reports.length === 1);
    h.overlayKeys.push(["s"], ["\x1b"]);
    await command(h, "");
    assert.equal((await manage(h, { action: "status", id: 1 })).state, "done");
    assert.equal(h.reports.length, 1);
    await manage(h, { action: "message", id: 1, message: "Now focus on errors" });
    await waitFor(() => h.reports.length === 2);
    assert.match(JSON.stringify(service.requests.at(-1).messages), /Now focus on errors/);
  } finally { await h.close(); }
});


test("dashboard m on a failed agent shows the error and never opens the input", async () => {
  const service = await modelServer("error");
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", name: "broken", purpose: "Fail" });
    await waitFor(() => h.reports.length === 1);
    assert.equal((await manage(h, { action: "status", id: 1 })).state, "failed");
    h.overlayKeys.push(["m"], ["\x1b"]);
    await command(h, "");
    assert.deepEqual(h.inputs, []);
    assert.ok(h.notifications.some((item) => item.level === "error" && /This agent is closed/.test(item.message)));
  } finally { await h.close(); }
});

test("the widget holds only live agents: a finished one clears it and stops its clock", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const service = await modelServer("success");
  const h = commandHarness(service);
  const theme = { fg: (_color, text) => text };
  try {
    await manage(h, { action: "start", name: "one", purpose: "GATE-one list the files" });
    assert.equal(h.widgets.filter(Boolean).at(-1)({}, theme).render(120).length, 1);
    service.open("one");
    await waitFor(() => h.reports.length === 1);
    assert.equal(h.widgets.at(-1), undefined, "no widget once the last agent finished");
    const updates = h.widgets.length;
    t.mock.timers.tick(5000);
    assert.equal(h.widgets.length, updates, "the clock stopped");
  } finally { await h.close(); }
});

test("pruning keeps the newest 50 finished runs and never drops live or questioned ones", () => {
  const runs = new Map();
  const add = (id, state, ended, question = false) => runs.set(id, { id, ended, job: { state, question: question ? { text: "?" } : undefined } });
  for (let id = 1; id <= 60; id++) add(id, "done", id);
  add(100, "running");
  add(101, "starting");
  add(102, "failed", 0);
  add(103, "running", undefined, true);
  add(104, "done", 0, true);
  const dropped = extension.pruneRuns(runs);
  assert.deepEqual(dropped.sort((a, b) => a - b), [...Array.from({ length: 10 }, (_unused, index) => index + 1), 102]);
  const kept = [...runs.keys()].sort((a, b) => a - b);
  assert.deepEqual(kept, [...Array.from({ length: 50 }, (_unused, index) => index + 11), 100, 101, 103, 104]);
  assert.deepEqual(extension.pruneRuns(runs), []);
});

test("confidence is read leniently; a missing or inline label is not a verdict", () => {
  assert.equal(extension.parseConfidence("Done.\nConfidence: high"), "high");
  assert.equal(extension.parseConfidence("Done.\n\n**Confidence: Medium**\n\n"), "medium");
  assert.equal(extension.parseConfidence("- confidence level: low."), "low");
  assert.equal(extension.parseConfidence("Confidence: high\nMore text after"), undefined);
  assert.equal(extension.parseConfidence("Confidence: certain"), undefined);
  assert.equal(extension.parseConfidence(""), undefined);
  // Long answers are cut at a paragraph break and point to the full report.
  const long = `${[1, 2, 3, 4].map((n) => `Paragraph ${n} ${"x".repeat(400)}`).join("\n\n")}\nConfidence: low`;
  assert.match(extension.boundedSummary(long, "/tmp/report.md"), /Paragraph 3 x+\n…full report: \/tmp\/report\.md$/);
});


test("fan-out start launches every agent at once and returns all IDs", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    const started = await manage(h, { action: "start", agents: [
      { name: "alpha", purpose: "Inspect parser" }, { name: "beta", purpose: "Inspect lexer" },
    ] });
    assert.deepEqual(started.map((run) => run.id), [1, 2]);
    assert.deepEqual(started.map((run) => run.name), ["alpha", "beta"]);
    await waitFor(() => h.reports.length === 2);
    assert.equal((await manage(h, { action: "list" })).length, 2);
    await assert.rejects(manage(h, { action: "start", name: "solo", purpose: "x", agents: [{ name: "a", purpose: "b" }] }), /not both/);
    await assert.rejects(manage(h, { action: "start", agents: Array.from({ length: 7 }, (_unused, index) => ({ name: `n${index}`, purpose: "Inspect" })) }), /Start at most 6/);
  } finally { await h.close(); }
});

test("an invalid entry starts no agents, even when earlier entries are valid", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    await assert.rejects(manage(h, { action: "start", agents: [
      { name: "good", purpose: "Inspect parser" }, { name: "bad", purpose: "Inspect lexer", model: "missing/model" },
    ] }), /unavailable/);
    await assert.rejects(manage(h, { action: "start", agents: [
      { name: "good", purpose: "Inspect parser" }, { name: "empty", purpose: " " },
    ] }), /name and purpose/);
    await assert.rejects(manage(h, { action: "start", agents: [
      { name: "one", purpose: "Write", readOnly: false }, { name: "two", purpose: "Write", readOnly: false },
    ] }), /one writable/);
    assert.deepEqual(await manage(h, { action: "list" }), []);
    assert.equal(service.requests.length, 0);
  } finally { await h.close(); }
});

test("wait resolves only when every listed agent has finished, whichever finishes first", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", agents: [
      { name: "alpha", purpose: "GATE-alpha inspect parser" }, { name: "beta", purpose: "GATE-beta inspect lexer" },
    ] });
    await waitFor(() => service.requests.length === 2);
    let resolved = false;
    const waiting = manage(h, { action: "wait", ids: [1, 2] }).then((value) => { resolved = true; return value; });
    service.open("beta");
    await waitFor(() => h.reports.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(resolved, false, "one finished agent is not enough");
    service.open("alpha");
    const result = await waiting;
    assert.equal(result.outcome, "done");
    assert.deepEqual(result.agents.map((agent) => [agent.id, agent.state]), [[1, "done"], [2, "done"]]);
    assert.match(result.agents[0].summary, /No actionable findings/);
    assert.equal(result.agents[0].question, undefined);
  } finally { await h.close(); }
});

test("wait with until any returns once one listed agent finishes, and a later wait covers the rest", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", agents: [
      { name: "alpha", purpose: "GATE-alpha inspect parser" }, { name: "beta", purpose: "GATE-beta inspect lexer" },
    ] });
    await waitFor(() => service.requests.length === 2);
    const waiting = manage(h, { action: "wait", ids: [1, 2], until: "any" });
    service.open("beta");
    const early = await waiting;
    assert.equal(early.outcome, "done");
    assert.deepEqual(early.agents.map((agent) => [agent.id, agent.state]), [[1, "running"], [2, "done"]]);
    assert.match(early.agents[1].summary, /No actionable findings/);
    const rest = manage(h, { action: "wait", ids: [1] });
    service.open("alpha");
    assert.equal((await rest).agents[0].state, "done");
  } finally { await h.close(); }
});

test("wait defaults to model-started running agents, and reports unknown IDs per agent", async () => {
  {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    await command(h, "manual: GATE-manual inspect lexer");
    await manage(h, { action: "start", agents: [{ name: "model", purpose: "GATE-model inspect parser" }] });
    await waitFor(() => service.requests.length === 2);
    let resolved = false;
    const waiting = manage(h, { action: "wait" }).then((value) => { resolved = true; return value; });
    service.open("manual");
    await waitFor(() => h.reports.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(resolved, false, "the manual agent is not in the default set");
    service.open("model");
    const result = await waiting;
    assert.deepEqual(result.agents.map((agent) => agent.id), [2]);
    assert.deepEqual(await manage(h, { action: "wait" }), { outcome: "none", agents: [] });
  } finally { await h.close(); }
  }
  {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    assert.deepEqual(await manage(h, { action: "wait" }), { outcome: "none", agents: [] });
    await manage(h, { action: "start", name: "finished", purpose: "Inspect" });
    await waitFor(() => h.reports.length === 1);
    const waited = await manage(h, { action: "wait", ids: [999, 1, 1] });
    assert.equal(waited.outcome, "done");
    assert.deepEqual(waited.agents.map((agent) => [agent.id, agent.state]), [[999, "unknown"], [1, "done"]]);
    const description = h.registeredTools.get("mini_agents").description;
    assert.match(description, /default 300/);
    assert.match(description, /message reply/);
  } finally { await h.close(); }
  }
});

test("wait returns early when an agent asks a question, so the main model can answer", async () => {
  const service = await modelServer("question");
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", agents: [{ name: "asker", purpose: "Ask a question" }] });
    const asked = await manage(h, { action: "wait", ids: [1], timeoutSeconds: 30 });
    assert.equal(asked.outcome, "question");
    assert.equal(asked.agents[0].state, "running");
    assert.match(asked.agents[0].question, /Which file/);
    await manage(h, { action: "message", id: 1, message: "src/main.ts" });
    const finished = await manage(h, { action: "wait", ids: [1], timeoutSeconds: 30 });
    assert.equal(finished.outcome, "done");
    assert.equal(finished.agents[0].state, "done");
  } finally { await h.close(); }
});

test("a wait gives up at its timeout or honors the tool call's abort, and never leaves agents or listeners behind", async () => {
  {
  const service = await modelServer("hang");
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", name: "slow", purpose: "Inspect" });
    const signal = new AbortController().signal;
    const started = Date.now();
    const result = await h.registeredTools.get("mini_agents").execute("wait", { action: "wait", ids: [1], timeoutSeconds: 1 }, signal, undefined, h.context);
    const waited = JSON.parse(result.content[0].text);
    assert.equal(waited.outcome, "timeout");
    assert.equal(waited.agents[0].state, "running");
    assert.ok(Date.now() - started >= 900, "waits about a second");
    assert.equal(getEventListeners(signal, "abort").length, 0);
    await manage(h, { action: "stop", id: 1 });
  } finally { await h.close(); }
  }
  {
  const service = await modelServer("hang");
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", name: "slow", purpose: "Inspect" });
    await waitFor(() => service.requests.length === 1);
    const controller = new AbortController();
    const started = Date.now();
    const pending = h.registeredTools.get("mini_agents").execute("wait", { action: "wait", ids: [1] }, controller.signal, undefined, h.context);
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(pending, /Wait cancelled/);
    assert.ok(Date.now() - started < 1000, "the abort does not wait for the timeout");
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    assert.equal((await manage(h, { action: "status", id: 1 })).state, "running");
    await manage(h, { action: "stop", id: 1 });
  } finally { await h.close(); }
  }
});


test("a routed read-only agent escalates once on failure or low confidence, keeping its ID", async () => {
  {
  const service = await modelServer("success", { ladder: true, fail: ["fixture-lite"] });
  const h = commandHarness(service);
  try {
    const started = await manage(h, { action: "start", name: "lookup", purpose: "list the files in src" });
    assert.equal(started.model, "mini-fixture/fixture-lite");
    assert.equal(started.tier, "fast");
    await waitFor(() => h.reports.length === 1);
    const status = await manage(h, { action: "status", id: started.id });
    assert.equal(status.state, "done");
    assert.equal(status.model, "mini-fixture/fixture-pro");
    assert.equal(status.tier, "default");
    assert.equal(status.escalatedFrom, "mini-fixture/fixture-lite");
    assert.deepEqual(service.requests.map((request) => request.model), ["fixture-lite", "fixture-pro"]);
    assert.match(h.reports[0].content, /^✓ #1 lookup .*fixture-pro · escalated from mini-fixture\/fixture-lite/);
  } finally { await h.close(); }
  }
  {
  const service = await modelServer("success", { ladder: true, confidence: { "fixture-lite": "low", "fixture-pro": "high" } });
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", name: "lookup", purpose: "list the files in src" });
    await waitFor(() => h.reports.length === 1);
    assert.equal(service.requests.length, 2);
    const status = await manage(h, { action: "status", id: 1 });
    assert.equal(status.model, "mini-fixture/fixture-pro");
    assert.equal(status.confidence, "high");
    assert.equal(status.escalatedFrom, "mini-fixture/fixture-lite");
  } finally { await h.close(); }
  }
});


test("an agent that stays low or fails on both tiers gets no third attempt", async () => {
  for (const [mode, confidence] of [["success", { "fixture-lite": "low", "fixture-pro": "low" }], ["error", {}]]) {
    const service = await modelServer(mode, { ladder: true, confidence });
    const h = commandHarness(service);
    try {
      await manage(h, { action: "start", name: "lookup", purpose: "list the files in src" });
      await waitFor(() => h.reports.length === 1);
      assert.deepEqual(service.requests.map((request) => request.model), ["fixture-lite", "fixture-pro"], mode);
      const status = await manage(h, { action: "status", id: 1 });
      // A failed retry reverts to the first model, so only a retry that ran to completion is credited.
      assert.equal(status.escalatedFrom, mode === "error" ? undefined : "mini-fixture/fixture-lite");
      assert.equal(status.state, mode === "error" ? "failed" : "done");
    } finally { await h.close(); }
  }
});

test("strong, explicit-model and writable agents never retry", async () => {
  const service = await modelServer("error", { ladder: true });
  const h = commandHarness(service);
  try {
    const started = await manage(h, { action: "start", name: "debugger", purpose: "debug the crash" });
    assert.equal(started.tier, "strong");
    await waitFor(() => h.reports.length === 1);
    assert.equal(service.requests.length, 1);
    assert.equal((await manage(h, { action: "status", id: started.id })).state, "failed");
  } finally { await h.close(); }
  {
  const pinned = await modelServer("error", { ladder: true });
  const explicit = commandHarness(pinned);
  try {
    const run = await manage(explicit, { action: "start", name: "pinned", purpose: "list the files in src", model: "mini-fixture/fixture-lite" });
    assert.equal(run.tier, undefined);
    await waitFor(() => explicit.reports.length === 1);
    assert.equal(pinned.requests.length, 1);
  } finally { await explicit.close(); }

  const service = await modelServer("success", { ladder: true, fail: ["fixture-lite"] });
  const h = commandHarness(service);
  try {
    // The bootstrap run uses the default tier (fixture-pro), which succeeds and provides the parent executor.
    await command(h, "--write bootstrap: Prepare parent executor");
    await waitFor(() => h.reports.length === 1);
    const parentContext = h.parent.extensionRunner.createToolContext("writer", undefined);
    const writer = await manage(h, { action: "start", name: "writer", purpose: "list the files in src", readOnly: false }, parentContext);
    assert.equal(writer.tier, "fast");
    await waitFor(() => h.reports.length === 2);
    assert.equal((await manage(h, { action: "status", id: writer.id })).state, "failed");
    assert.deepEqual(service.requests.slice(1).map((request) => request.model), ["fixture-lite"]);
  } finally { await h.close(); }
  }
});


test("a failed retry keeps the first answer, ends done with low confidence and notes the retry", async () => {
  const service = await modelServer("success", { ladder: true, fail: ["fixture-pro"], confidence: { "fixture-lite": "low" } });
  const h = commandHarness(service);
  try {
    const started = await manage(h, { action: "start", name: "lookup", purpose: "list the files in src" });
    await waitFor(() => h.reports.length === 1);
    assert.deepEqual(service.requests.map((request) => request.model), ["fixture-lite", "fixture-pro"]);
    const status = await manage(h, { action: "status", id: started.id });
    assert.equal(status.state, "done");
    assert.equal(status.confidence, "low");
    assert.equal(status.model, "mini-fixture/fixture-lite");
    assert.equal(status.escalatedFrom, undefined);
    assert.match(status.summary, /No actionable findings/);
    assert.ok(status.log.some((line) => /retry on mini-fixture\/fixture-pro failed: /.test(line)), JSON.stringify(status.log));
    assert.match(h.reports[0].content, /retry on mini-fixture\/fixture-pro failed: /);
    assert.match(h.reports[0].content, /No actionable findings/);
  } finally { await h.close(); }
});

test("a question returned by a pending wait is not repeated, and later waits block until it is answered", async () => {
  const service = await modelServer("question");
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", name: "asker", purpose: "GATE-q Ask a question" });
    await waitFor(() => service.requests.length === 1);
    const waiting = manage(h, { action: "wait", ids: [1], timeoutSeconds: 30 });
    service.open("q");
    const asked = await waiting;
    assert.equal(asked.outcome, "question");
    assert.match(asked.agents[0].question, /Which file/);
    assert.equal(h.questions.length, 1);
    assert.doesNotMatch(h.questions[0].content, /Which file/);

    const started = Date.now();
    const again = await manage(h, { action: "wait", ids: [1], timeoutSeconds: 1 });
    assert.equal(again.outcome, "timeout", "an already returned question must not return again");
    assert.ok(Date.now() - started >= 900, "the second wait blocks until its timeout");

    await manage(h, { action: "message", id: 1, message: "src/main.ts" });
    const finished = await manage(h, { action: "wait", ids: [1], timeoutSeconds: 30 });
    assert.equal(finished.outcome, "done");
    assert.equal(finished.agents[0].state, "done");
  } finally { await h.close(); }
});

test("escalation is skipped when less than five minutes of the run limit remain", async () => {
  const previous = process.env.MINI_AGENTS_RUN_LIMIT_MS;
  process.env.MINI_AGENTS_RUN_LIMIT_MS = "120000";
  const service = await modelServer("success", { ladder: true, fail: ["fixture-lite"] });
  const h = commandHarness(service);
  try {
    const started = await manage(h, { action: "start", name: "lookup", purpose: "list the files in src" });
    await waitFor(() => h.reports.length === 1);
    assert.deepEqual(service.requests.map((request) => request.model), ["fixture-lite"]);
    assert.equal((await manage(h, { action: "status", id: started.id })).state, "failed");
  } finally {
    await h.close();
    if (previous === undefined) delete process.env.MINI_AGENTS_RUN_LIMIT_MS;
    else process.env.MINI_AGENTS_RUN_LIMIT_MS = previous;
  }
});


test("low confidence escalates only from fast, while failures escalate from fast or default but never strong", async () => {
  const lowConfidence = await modelServer("success", { ladder: true, confidence: { "fixture-pro": "low" } });
  const quiet = commandHarness(lowConfidence);
  try {
    const started = await manage(quiet, { action: "start", name: "survey", purpose: "inspect the parser module" });
    assert.equal(started.tier, "default");
    await waitFor(() => quiet.reports.length === 1);
    assert.deepEqual(lowConfidence.requests.map((request) => request.model), ["fixture-pro"]);
    assert.equal((await manage(quiet, { action: "status", id: started.id })).confidence, "low");
  } finally { await quiet.close(); }

  const failing = await modelServer("success", { ladder: true, fail: ["fixture-pro"] });
  const h = commandHarness(failing);
  try {
    const started = await manage(h, { action: "start", name: "survey", purpose: "inspect the parser module" });
    await waitFor(() => h.reports.length === 1);
    assert.deepEqual(failing.requests.map((request) => request.model), ["fixture-pro", "fixture-max"]);
    const status = await manage(h, { action: "status", id: started.id });
    assert.equal(status.tier, "strong");
    assert.equal(status.state, "done");
    assert.equal(status.escalatedFrom, "mini-fixture/fixture-pro");
  } finally { await h.close(); }
});


test("an unparseable settings file warns once, ignores the saved model, and never repeats per start", async () => {
  const service = await modelServer("success", { ladder: true });
  const h = commandHarness(service);
  writeFileSync(join(h.agentDir, "mini-agents-models.json"), "{ not json");
  try {
    await manage(h, { action: "start", name: "one", purpose: "list the files in src" });
    await waitFor(() => h.reports.length === 1);
    await manage(h, { action: "start", name: "two", purpose: "list the files in src" });
    await waitFor(() => h.reports.length === 2);
    const warnings = h.notifications.filter((item) => item.level === "warning" && /ignoring the saved model in .*mini-agents-models\.json/.test(item.message));
    assert.equal(warnings.length, 1);
  } finally { await h.close(); }
});

test("a tool name the parent cannot call fails the start before anything launches", async () => {
  const service = await modelServer("write");
  const h = commandHarness(service);
  try {
    await command(h, "--write bootstrap: Prepare parent executor");
    await waitFor(() => h.reports.length === 1);
    const parentContext = h.parent.extensionRunner.createToolContext("direct", undefined);
    await assert.rejects(manage(h, { action: "start", name: "fixer", purpose: "Fix it", readOnly: false, tools: ["read", "no_such_tool"] }, parentContext), /Tools not callable.*no_such_tool/);
    assert.equal((await manage(h, { action: "list" })).length, 1, "no agent was started");
  } finally { await h.close(); }
});

test("a repeated identical read returns a short pointer; a changed file, another range or an error reads in full", () => {
  const cwd = fixture();
  const memo = extension.createReadMemo(cwd);
  const text = (value) => [{ type: "text", text: value }];
  assert.equal(memo({ path: "a.ts" }, text("one"), false), undefined);
  const pointer = memo({ path: join(cwd, "a.ts") }, text("one"), false);
  assert.match(pointer, /already read this exact range of .*a\.ts/);
  assert.doesNotMatch(pointer, /offset=/);
  assert.equal(memo({ path: "a.ts" }, text("two"), false), undefined, "changed content reads in full");
  assert.match(memo({ path: "a.ts" }, text("two"), false), /Unchanged/);
  assert.equal(memo({ path: "a.ts", offset: 40 }, text("two"), false), undefined, "another range reads in full");
  assert.equal(memo({ path: "b.ts" }, text("x"), true), undefined);
  assert.equal(memo({ path: "b.ts" }, text("x"), true), undefined, "errors never become pointers");
  const image = [{ type: "image", data: "", mimeType: "image/png" }];
  assert.equal(memo({ path: "c.png" }, image, false), undefined);
  assert.equal(memo({ path: "c.png" }, image, false), undefined, "images never become pointers");
  const cut = "line\n\n[Showing lines 1-1122 of 1357 (50KB limit). Use offset=1123 to continue.]";
  memo({ path: "big.ts" }, text(cut), false);
  assert.match(memo({ path: "big.ts" }, text(cut), false), /read with offset=1123/);
});

test("a child's second identical read sends the model a pointer, not a second copy", async () => {
  const service = await modelServer("reread");
  const h = commandHarness(service);
  try {
    writeFileSync(join(h.context.cwd, "notes.txt"), "UNIQUE-NOTES-CONTENT\n".repeat(50));
    await manage(h, { action: "start", name: "reader", purpose: "Read the notes" });
    await waitFor(() => h.reports.length === 1);
    const results = service.requests.at(-1).messages.filter((message) => message.role === "tool").map((message) => JSON.stringify(message.content));
    assert.equal(results.length, 2);
    assert.match(results[0], /UNIQUE-NOTES-CONTENT/);
    assert.doesNotMatch(results[1], /UNIQUE-NOTES-CONTENT/);
    assert.match(results[1], /Unchanged: you already read this exact range of notes\.txt/);
    assert.match(JSON.stringify(service.requests[0]), /read each file once/);
  } finally { await h.close(); }
});

/** The text of a chat message, whether its content is a string or parts. */
const textOf = (message) => typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join("");
/** The first request a named agent sent. */
const firstOf = (service, name) => service.requests.find((request) => JSON.stringify(request).includes(`named ${name}.`));

test("agents of one batch send byte-identical system prompts and the same first-message prefix up to their own task", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", agents: [
      { name: "alpha", purpose: "Check retries" }, { name: "beta", purpose: "Check timeouts" },
    ] });
    await waitFor(() => h.reports.length === 2);
    const [alpha, beta] = [firstOf(service, "alpha"), firstOf(service, "beta")];
    assert.equal(alpha.messages[0].role, "system");
    assert.equal(JSON.stringify(alpha.messages[0]), JSON.stringify(beta.messages[0]));
    assert.doesNotMatch(textOf(alpha.messages[0]), /alpha|Check retries/);
    const [a, b] = [textOf(alpha.messages[1]), textOf(beta.messages[1])];
    const own = a.indexOf("You are a background mini-agent named alpha.");
    assert.ok(own > 0);
    assert.equal(a.slice(0, own), b.slice(0, own));
    assert.ok(a.indexOf("<launch_workspace>") < own, "the launch workspace comes before the agent's own part");
    assert.match(a.slice(own), /Purpose: Check retries$/);
    // A follow-up continues the conversation and does not repeat the agent's name.
    await manage(h, { action: "message", id: 1, message: "Now FOLLOWUP-MARKER the sad paths" });
    await waitFor(() => h.reports.length === 3);
    const followUp = service.requests.at(-1);
    assert.match(JSON.stringify(followUp), /FOLLOWUP-MARKER/);
    assert.equal(JSON.stringify(followUp).split("You are a background mini-agent named alpha.").length, 2, "the name stays once, in the first message");
    assert.equal((await manage(h, { action: "status", id: 1 })).state, "done");
  } finally { await h.close(); }
});

test("thinking: an explicit level holds, a chosen model takes the parent's level capped at the purpose's tier with routing on, and the parent's without it", async () => {
  const service = await modelServer("success", { extraModel: true });
  const h = commandHarness(service);
  const settingsPath = join(h.agentDir, "mini-agents-models.json");
  try {
    h.context.thinkingLevel = "xhigh";
    const pinned = await manage(h, { action: "start", name: "pinned", purpose: "debug the crash", thinking: "minimal" });
    assert.equal(pinned.thinking, "minimal");
    await waitFor(() => h.reports.length === 1);
    const lookup = await manage(h, { action: "start", name: "lookup", purpose: "list the files in src", model: "mini-fixture/fixture" });
    assert.deepEqual([lookup.model, lookup.tier, lookup.thinking], ["mini-fixture/fixture", undefined, "low"]);
    await waitFor(() => h.reports.length === 2);
    const review = await manage(h, { action: "start", name: "review", purpose: "debug the crash", model: "mini-fixture/fixture" });
    assert.equal(review.thinking, "high");
    await waitFor(() => h.reports.length === 3);
    // The cap never raises a lower parent level.
    h.context.thinkingLevel = "minimal";
    const low = await manage(h, { action: "start", name: "low", purpose: "debug the crash", model: "mini-fixture/fixture" });
    assert.equal(low.thinking, "minimal");
    await waitFor(() => h.reports.length === 4);
    h.context.thinkingLevel = "xhigh";
    writeFileSync(settingsPath, JSON.stringify({ routing: false }));
    const parent = await manage(h, { action: "start", name: "parent", purpose: "list the files in src", model: "mini-fixture/fixture" });
    assert.equal(parent.thinking, "xhigh");
    await waitFor(() => h.reports.length === 5);
    await assert.rejects(manage(h, { action: "start", name: "bad", purpose: "x", thinking: "turbo" }), /thinking must be one of/);
  } finally { await h.close(); }
});

test("progress redraws only when the widget would change, and activity updates are spaced out", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", name: "slow", purpose: "GATE-slow inspect parser" });
    await waitFor(() => service.requests.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const before = h.widgets.length;
    for (let i = 0; i < 20; i++) await manage(h, { action: "list" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Twenty refreshes that change nothing redraw at most once, for the elapsed second ticking over.
    assert.ok(h.widgets.length - before <= 1, `${h.widgets.length - before} redraws`);
    service.open("slow");
    await waitFor(() => h.reports.length === 1);
    assert.equal(h.widgets.at(-1), undefined, "a finished agent clears the widget at once");
  } finally { await h.close(); }
});

const skill = (name) => ({ name, description: `The ${name} workflow`, filePath: `/skills/${name}/SKILL.md`, baseDir: `/skills/${name}`,
  sourceInfo: { source: "user", path: `/skills/${name}/SKILL.md` }, disableModelInvocation: false });

test("context levels and skill selection validate their input", () => {
  assert.equal(extension.parseContext(undefined), "project");
  assert.equal(extension.parseContext("none"), "none");
  assert.throws(() => extension.parseContext(true), /context must be one of none, project, conversation/);
  const available = [skill("review"), skill("html")];
  assert.deepEqual(extension.selectSkills(available, undefined), []);
  assert.deepEqual(extension.selectSkills(available, ["html"]).map((s) => s.name), ["html"]);
  assert.deepEqual(extension.selectSkills(available, ["*"]).map((s) => s.name), ["review", "html"]);
  assert.throws(() => extension.selectSkills(available, ["nope"]), /Unknown skill: nope/);
});

test("the start command reads context and skills", () => {
  assert.deepEqual(extension.parseStartCommand('--context none --skills "review, html" --web audit: check retries'), {
    name: "audit", purpose: "check retries", pr: false, web: true, context: "none", skills: ["review", "html"],
  });
  assert.deepEqual(extension.parseStartCommand("--write fix: the parser"), { name: "fix", purpose: "the parser", pr: false, readOnly: false });
  assert.throws(() => extension.parseStartCommand("--context"), /needs a value/);
  assert.throws(() => extension.parseStartCommand("no separator"), /name>: <purpose>/);
});

test("provider failures are told apart from task failures by their text", () => {
  for (const text of ["429 Too Many Requests", "OpenCode Go usage limit reached", "Model x has been deprecated", "401 Unauthorized",
    "Your subscription has ended", "503 Service Unavailable", "fetch failed", "Model a/b cannot run in a child session."]) {
    assert.ok(extension.isProviderFailure(text), text);
  }
  for (const text of ["The model returned no text result.", "Incomplete response: length", "Cancelled by user"]) {
    assert.ok(!extension.isProviderFailure(text), text);
  }
});

test("context none and named skills shape what the child sees", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    writeFileSync(join(h.context.cwd, "AGENTS.md"), "PROJECT-RULE-MARKER\n");
    h.events.get("before_agent_start")({ systemPromptOptions: { skills: [skill("review"), skill("html")] } });
    await manage(h, { action: "start", agents: [
      { name: "fresh", purpose: "Look at retries", context: "none" },
      { name: "project", purpose: "Look at retries", skills: ["html"] },
    ] });
    await waitFor(() => h.reports.length === 2);
    const system = (name) => JSON.stringify(service.requests.find((request) => JSON.stringify(request).includes(`named ${name}`)).messages[0]);
    assert.match(system("fresh"), /no background from the main session/);
    assert.doesNotMatch(system("fresh"), /PROJECT-RULE-MARKER/);
    assert.doesNotMatch(system("fresh"), /The review workflow/);
    assert.match(system("project"), /PROJECT-RULE-MARKER/);
    assert.match(system("project"), /The html workflow/);
    assert.doesNotMatch(system("project"), /The review workflow/);
    const listed = await manage(h, { action: "list" });
    assert.deepEqual(listed.map((run) => run.context), ["none", "project"]);
    await assert.rejects(manage(h, { action: "start", name: "x", purpose: "y", skills: ["missing"] }), /Unknown skill: missing/);
    await assert.rejects(manage(h, { action: "start", name: "x", purpose: "y", context: "everything" }), /context must be one of/);
  } finally { await h.close(); }
});

test("a model that cannot serve the run falls back once to another model and keeps the run", async () => {
  const service = await modelServer("success", { ladder: true, fail: ["fixture-lite"], failStatus: 429 });
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", name: "lookup", purpose: "Inspect the parser", model: "mini-fixture/fixture-lite" });
    await waitFor(() => h.reports.length === 1);
    const status = await manage(h, { action: "status", id: 1 });
    assert.equal(status.state, "done");
    assert.equal(status.fallbackFrom, "mini-fixture/fixture-lite");
    assert.notEqual(status.model, "mini-fixture/fixture-lite");
    assert.match(h.reports[0].content, /fell back from mini-fixture\/fixture-lite/);
    assert.ok(status.log.some((line) => /could not serve the run.*falling back/.test(line)));
  } finally { await h.close(); }
});

test("a task failure is not a provider failure, so it never falls back", async () => {
  const service = await modelServer("success", { ladder: true, fail: ["fixture-lite"] });
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", name: "lookup", purpose: "Inspect the parser", model: "mini-fixture/fixture-lite" });
    await waitFor(() => h.reports.length === 1);
    const status = await manage(h, { action: "status", id: 1 });
    assert.equal(status.state, "failed");
    assert.equal(status.fallbackFrom, undefined);
  } finally { await h.close(); }
});

test("each run writes a timestamped trace and reports its turn and tool totals", async () => {
  const service = await modelServer("reread");
  const h = commandHarness(service);
  try {
    writeFileSync(join(h.context.cwd, "notes.txt"), "notes\n");
    await manage(h, { action: "start", name: "reader", purpose: "Read the notes" });
    await waitFor(() => h.reports.length === 1);
    const status = await manage(h, { action: "status", id: 1 });
    const trace = readFileSync(join(dirname(status.reportPath), "trace.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(trace.map((entry) => entry.type), ["response", "tool", "response", "tool", "response", "end"]);
    assert.ok(trace.every((entry) => !Number.isNaN(Date.parse(entry.at))));
    assert.equal(trace.find((entry) => entry.type === "tool").name, "read");
    assert.match(status.stats, /^3 turns · model \d+s · 2 tools \d+s · in \d/);
    assert.match(readFileSync(status.reportPath, "utf8"), /3 turns · model/);
  } finally { await h.close(); }
});

/** A second extension instance over the same agent directory and session, as after /reload. */
function reloadExtension(h) {
  const tools = new Map();
  const events = new Map();
  const reports = [];
  extension.default({
    registerTool: (tool) => tools.set(tool.name, tool), getActiveTools: () => [...tools.keys()],
    getSettings: () => ({ retry: { enabled: false }, compaction: { enabled: false } }), sendUserMessage: () => {},
    on: (name, handler) => events.set(name, handler), registerCommand: () => {}, registerShortcut: () => {}, registerMessageRenderer: () => {},
    sendMessage: (message) => reports.push(message),
  });
  events.get("session_start")({ type: "session_start", reason: "reload" }, h.context);
  const call = async (params) => JSON.parse((await tools.get("mini_agents").execute("reload", params, undefined, undefined, h.context)).content[0].text);
  return { call, reports, close: () => events.get("session_shutdown")() };
}

test("runs survive a reload: finished results stay readable and an interrupted run resumes its conversation", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  let second;
  try {
    h.context.sessionManager = core.SessionManager.create(h.context.cwd, fixture());
    h.events.get("session_start")({ type: "session_start", reason: "startup" }, h.context);
    await manage(h, { action: "start", name: "finished", purpose: "Inspect parser" });
    await waitFor(() => h.reports.length === 1);
    await manage(h, { action: "start", name: "slow", purpose: "GATE-slow inspect lexer UNIQUE-TASK" });
    await waitFor(() => service.requests.length === 2);
    await h.events.get("session_shutdown")();
    second = reloadExtension(h);
    const listed = await second.call({ action: "list" });
    assert.deepEqual(listed.map((run) => [run.id, run.name, run.state]), [[1, "finished", "done"], [2, "slow", "interrupted"]]);
    assert.match((await second.call({ action: "status", id: 1 })).summary, /No actionable findings/);
    service.open("slow");
    await second.call({ action: "message", id: 2, message: "Carry on where you stopped" });
    await waitFor(() => second.reports.length === 1);
    assert.equal((await second.call({ action: "status", id: 2 })).state, "done");
    const history = JSON.stringify(service.requests.at(-1).messages);
    assert.match(history, /UNIQUE-TASK/, "the resumed conversation keeps the original task");
    assert.match(history, /Carry on where you stopped/);
    assert.ok(h.notifications.some((item) => /1 mini-agent was interrupted by the restart \(#2\)/.test(item.message)));
    const fresh = await second.call({ action: "start", name: "next", purpose: "Inspect tokens" });
    assert.equal(fresh.id, 3, "IDs continue after restored runs");
  } finally { await second?.close(); await h.close(); }
});

const plain = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text };
const paintPlain = (_color, text) => text;
const view = (overrides = {}) => ({ id: 4, name: "auth-review", state: "running", activity: "reading session.ts", model: "gpt-6.2-sol",
  thinking: "high", elapsedMs: 72_000, tokens: 38_000, cost: 0.21, turns: 7, ...overrides });

test("a widget row shows time, tokens and activity, and the model only after a retry moved the run", () => {
  const line = extension.agentLine(view(), 120, paintPlain);
  assert.match(line, /#4 auth-review · 1m12s · ↓38K · reading session\.ts$/);
  assert.doesNotMatch(line, /gpt-6\.2-sol|high|\$0\.21/);
  assert.match(extension.agentLine(view({ fallbackFrom: "a/b" }), 120, paintPlain), /· ↻ gpt-6\.2-sol ·/);
  const done = extension.agentLine(view({ state: "done", confidence: "high" }), 120, paintPlain);
  assert.match(done, /✓ #4 auth-review · 1m12s · ↓38K · high$/);
  assert.match(extension.agentLine(view({ question: "Which file?" }), 120, paintPlain), /^\? #4 .* asks: Which file\?$/);
  assert.ok(extension.agentLine(view(), 30, paintPlain).replace(/\x1b\[[0-9;]*m/g, "").length <= 30);
});

test("the widget adds a totals header for two or more agents and folds rows that don't fit", () => {
  assert.equal(extension.widgetLines([view()], 120, 6, paintPlain).length, 1, "one agent needs no header");
  const two = extension.widgetLines([view(), view({ id: 5, question: "Ok?", tokens: 2000, cost: 0.1 })], 120, 6, paintPlain);
  assert.equal(two[0], "mini-agents · 1 running · 1 asking · ↓40K · $0.31 · ctrl+\\ dashboard");
  assert.equal(two.length, 3);
  const many = extension.widgetLines(Array.from({ length: 6 }, (_, i) => view({ id: i + 1 })), 120, 4, paintPlain);
  assert.equal(many.length, 4);
  assert.match(many.at(-1), /^\+4 more · ctrl\+\\$/);
});

test("the dashboard shows the selected agent's details beside the list when wide and below it when narrow", () => {
  const rows = [view(), view({ id: 3, name: "parser-tests", state: "done", confidence: "high" })];
  const detail = { purpose: "Review the token refresh path", context: "none", skills: ["review"], stats: "7 turns · model 41s · 12 tools 3s · in 120K · out 4.1K", recent: ["reading session.ts"] };
  const render = (width) => {
    const dashboard = extension.createDashboard({ rows: () => rows, detail: () => detail, tui: { requestRender: () => {}, terminal: { rows: 40 } }, theme: plain, done: () => {} });
    const lines = dashboard.render(width);
    dashboard.dispose();
    return lines;
  };
  const wide = render(130);
  assert.match(wide[1], /› ◐ #4 auth-review.* │ #4 auth-review · running/);
  assert.ok(wide.some((line) => / │ context none · skills review$/.test(line)));
  assert.ok(wide.some((line) => / │ 7 turns · model 41s .* · \$0\.21$/.test(line)));
  assert.ok(wide.some((line) => / │ ─ latest ─+/.test(line)));
  assert.ok(wide.every((line) => line.length <= 130));
  const narrow = render(80);
  assert.ok(!narrow.some((line) => line.includes(" │ ")));
  assert.ok(narrow.findIndex((line) => /^─+$/.test(line)) > narrow.findIndex((line) => /#3 parser-tests/.test(line)), "details follow the list");
  assert.ok(narrow.some((line) => line === "gpt-6.2-sol · high"));
});

test("the dashboard shows a worktree line, and a and d act only on worktree agents", () => {
  let worktree;
  const actions = [];
  const dashboard = extension.createDashboard({ rows: () => [view({ state: "done" })], detail: () => ({ purpose: "Edit", context: "project", skills: [], stats: "", recent: [], worktree }),
    tui: { requestRender: () => {}, terminal: { rows: 40 } }, theme: plain, done: (action) => actions.push(action) });
  try {
  dashboard.handleInput("a");
  assert.match(dashboard.render(130).at(-1), /#4 has no worktree/);
  assert.ok(!dashboard.render(130).some((line) => /worktree mini-agents/.test(line)));
  worktree = "mini-agents/4-auth-review";
  dashboard.handleInput("\x1b[B");
  const lines = dashboard.render(130);
  assert.ok(lines.some((line) => / │ worktree mini-agents\/4-auth-review$/.test(line)));
  assert.match(lines.at(-1), /a apply · d discard/);
  dashboard.handleInput("d");
  assert.deepEqual(actions, [{ kind: "discard", id: 4 }]);
  } finally { dashboard.dispose(); }
});

test("result and question cards collapse long answers and keep the text the model reads", async () => {
  const body = Array.from({ length: 20 }, (_, i) => `Paragraph ${i}.`).join("\n\n");
  const collapsed = extension.messageCard(`✓ #4 auth-review · 1m40s\n\n${body}`, "success", false, "ctrl+o to expand", 1, plain).render(80);
  assert.match(collapsed.find((line) => line.trim()), /✓ #4 auth-review · 1m40s/);
  assert.ok(collapsed.some((line) => /… \d+ more lines · ctrl\+o to expand/.test(line)));
  assert.ok(!collapsed.some((line) => line.includes("Paragraph 19.")));
  const expanded = extension.messageCard(`✓ #4 auth-review\n\n${body}`, "success", true, "ctrl+o to expand", 1, plain).render(80);
  assert.ok(expanded.some((line) => line.includes("Paragraph 19.")));
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", name: "card", purpose: "Inspect parser" });
    await waitFor(() => h.reports.length === 1);
    const options = { expanded: false, outputPad: 1, keyHint: (_id, text) => `ctrl+o ${text}` };
    const card = h.renderers.get("mini-agents-results")(h.reports[0], options, plain).render(100);
    assert.ok(card.some((line) => /✓ #1 card/.test(line)));
    assert.ok(card.some((line) => /No actionable findings/.test(line)));
    assert.ok(h.renderers.has("mini-agents-question"));
    assert.ok(!h.notifications.some((item) => /Results are in the conversation|card: done/.test(item.message)), "a finished run gets no duplicate toast");
  } finally { await h.close(); }
});

/** A saved session for the harness, so runs are persisted and restored as in a normal Pi session. */
function savedSession(h) {
  h.context.sessionManager = core.SessionManager.create(h.context.cwd, fixture());
  h.events.get("session_start")({ type: "session_start", reason: "startup" }, h.context);
}
/** Writes a run record into the harness's runs folder, as a previous session would have. */
function writeRecord(h, id, overrides = {}) {
  const directory = join(h.agentDir, "mini-agents-runs", `agent-saved-${id}`);
  mkdirSync(directory, { recursive: true });
  extension.saveRecord(directory, { id, parentSession: h.context.sessionManager.getSessionId(), name: `saved-${id}`, purpose: `Saved purpose ${id}`,
    cwd: h.context.cwd, model: "mini-fixture/fixture", thinking: "medium", context: "project", skills: [], options: { readOnly: true },
    state: "done", activity: "Finished", output: "Old answer", started: 1, ended: 2, tokens: 0, cost: 0,
    stats: { turns: 1, modelMs: 1, toolMs: 0, tools: 0, inputTokens: 1, outputTokens: 1 }, ...overrides });
  return directory;
}

test("an unsaved main session leaves no run records or child conversations on disk", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    h.events.get("session_start")({ type: "session_start", reason: "startup" }, h.context);
    await manage(h, { action: "start", name: "quiet", purpose: "Inspect parser", context: "conversation" });
    await waitFor(() => h.reports.length === 1);
    const folder = dirname((await manage(h, { action: "status", id: 1 })).reportPath);
    const files = readdirSync(folder);
    assert.ok(!files.includes("run.json"), files.join(", "));
    assert.ok(!files.some((file) => file.endsWith(".jsonl") && file !== "trace.jsonl"), files.join(", "));
  } finally { await h.close(); }
});

test("a second live instance on the same session neither restores nor saves its runs", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  let second;
  try {
    savedSession(h);
    await manage(h, { action: "start", name: "owned", purpose: "GATE-own inspect parser" });
    await waitFor(() => service.requests.length === 1);
    second = reloadExtension(h);
    assert.deepEqual(await second.call({ action: "list" }), [], "the live owner's runs stay with it");
    assert.ok(h.notifications.some((item) => /another Pi process .* owns this session's agents/.test(item.message)));
    service.open("own");
    await waitFor(() => h.reports.length === 1);
  } finally { await second?.close(); await h.close(); }
});

test("restore skips a malformed record but keeps its ID, and keeps saved skill names until resume", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  let second;
  try {
    h.context.sessionManager = core.SessionManager.create(h.context.cwd, fixture());
    writeRecord(h, 1, { skills: ["review"], state: "running" });
    writeRecord(h, 2, { stats: null });
    writeRecord(h, 3);
    second = reloadExtension(h);
    assert.deepEqual((await second.call({ action: "list" })).map((run) => [run.id, run.state]), [[1, "interrupted"], [3, "done"]]);
    const saved = JSON.parse(readFileSync(join(h.agentDir, "mini-agents-runs", "agent-saved-1", "run.json"), "utf8"));
    assert.deepEqual(saved.skills, ["review"], "skills survive restore before the skill list is known");
    assert.equal((await second.call({ action: "start", name: "next", purpose: "Inspect tokens" })).id, 4, "the malformed record's ID is not reused");
  } finally { await second?.close(); await h.close(); }
});

test("a run interrupted before its first model request restarts from its purpose under the same ID", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  let second;
  try {
    h.context.sessionManager = core.SessionManager.create(h.context.cwd, fixture());
    writeRecord(h, 1, { state: "starting", activity: "Preparing", output: "" });
    second = reloadExtension(h);
    await second.call({ action: "message", id: 1, message: "Focus on the lexer" });
    await waitFor(() => second.reports.length === 1);
    assert.equal((await second.call({ action: "status", id: 1 })).state, "done");
    const prompt = JSON.stringify(service.requests.at(-1).messages);
    assert.match(prompt, /Saved purpose 1/);
    assert.match(prompt, /Added when resuming: Focus on the lexer/);
  } finally { await second?.close(); await h.close(); }
});

test("an interrupted PR review whose saved snapshot is gone refuses to resume on a new revision", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  let second;
  try {
    h.context.sessionManager = core.SessionManager.create(h.context.cwd, fixture());
    writeRecord(h, 1, { state: "running", options: { readOnly: true, pr: true }, prSnapshot: { url: "https://github.com/o/p/pull/1", title: "t", body: "b",
      baseSha: "a".repeat(40), headSha: "b".repeat(40), baseRepo: "o/p", headRepo: "o/p", diffPath: join(h.agentDir, "missing.diff") } });
    second = reloadExtension(h);
    await assert.rejects(second.call({ action: "message", id: 1, message: "continue" }), /saved PR snapshot is gone/);
  } finally { await second?.close(); await h.close(); }
});

test("a fallback that also fails is the run's only retry", async () => {
  const service = await modelServer("success", { ladder: true, fail: ["fixture-lite", "fixture-pro", "fixture-max", "fixture"], failStatus: 429 });
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", name: "lookup", purpose: "Inspect the parser", model: "mini-fixture/fixture-lite" });
    await waitFor(() => h.reports.length === 1);
    assert.equal((await manage(h, { action: "status", id: 1 })).state, "failed");
    assert.equal(new Set(service.requests.map((request) => request.model)).size, 2, "first model plus one fallback, nothing more");
  } finally { await h.close(); }
});

test("a follow-up that hits a provider failure does not fall back to a model without the conversation", async () => {
  const service = await modelServer("success", { ladder: true, failAfter: { "fixture-lite": 1 }, failStatus: 429 });
  const h = commandHarness(service);
  try {
    await manage(h, { action: "start", name: "chat", purpose: "Inspect the parser", model: "mini-fixture/fixture-lite" });
    await waitFor(() => h.reports.length === 1);
    await manage(h, { action: "message", id: 1, message: "Elaborate on your previous answer" });
    await waitFor(() => h.reports.length === 2);
    const status = await manage(h, { action: "status", id: 1 });
    assert.equal(status.state, "failed");
    assert.equal(status.fallbackFrom, undefined);
    assert.ok(service.requests.every((request) => request.model === "fixture-lite"));
  } finally { await h.close(); }
});

test("a collapsed card's expand hint fits narrow terminals", () => {
  const body = Array.from({ length: 20 }, (_, i) => `Line ${i}`).join("\n\n");
  const lines = extension.messageCard(`✓ #1 x\n\n${body}`, "success", false, "ctrl+o to expand the full answer", 1, plain).render(28);
  assert.ok(lines.every((line) => line.replace(/\x1b\[[0-9;]*m/g, "").length <= 28), lines.join("\n"));
});

test("after a failed retry, the saved run and a follow-up keep the first answer's conversation", async () => {
  const service = await modelServer("success", { ladder: true, fail: ["fixture-pro"], confidence: { "fixture-lite": "low" } });
  const h = commandHarness(service);
  try {
    savedSession(h);
    await manage(h, { action: "start", name: "lookup", purpose: "list the files in src UNIQUE-FIRST" });
    await waitFor(() => h.reports.length === 1);
    const folder = dirname((await manage(h, { action: "status", id: 1 })).reportPath);
    const record = JSON.parse(readFileSync(join(folder, "run.json"), "utf8"));
    assert.equal(record.model, "mini-fixture/fixture-lite");
    assert.match(readFileSync(record.sessionFile, "utf8"), /No actionable findings/, "the record points at the kept answer's conversation");
    await manage(h, { action: "message", id: 1, message: "Now the tests" });
    await waitFor(() => h.reports.length === 2);
    const history = JSON.stringify(service.requests.at(-1).messages);
    assert.equal(service.requests.at(-1).model, "fixture-lite");
    assert.match(history, /UNIQUE-FIRST/);
    assert.match(history, /No actionable findings/);
  } finally { await h.close(); }
});

test("old finished run folders are pruned; live, interrupted, worktree and recent runs are kept", () => {
  const root = fixture();
  const day = 86_400_000;
  const now = Date.now();
  const make = (name, record) => {
    const directory = join(root, name);
    mkdirSync(directory);
    if (record) writeFileSync(join(directory, "run.json"), JSON.stringify(record));
    return directory;
  };
  make("old-done", { state: "done", started: now - 40 * day, ended: now - 40 * day });
  make("old-failed", { state: "failed", started: now - 40 * day });
  make("recent-done", { state: "done", started: now - 2 * day, ended: now - 2 * day });
  make("old-interrupted", { state: "interrupted", started: now - 40 * day });
  make("old-running", { state: "running", started: now - 40 * day });
  make("old-worktree", { state: "done", ended: now - 40 * day, worktree: { path: "/x" } });
  const legacy = make("legacy-no-record");
  utimesSync(legacy, new Date(now - 40 * day), new Date(now - 40 * day));
  mkdirSync(join(root, ".owners"));
  assert.equal(extension.pruneRunFolders(root, 30, now), 3, "old-done, old-failed and the legacy folder (aged by mtime)");
  assert.deepEqual(readdirSync(root).sort(), [".owners", "old-interrupted", "old-running", "old-worktree", "recent-done"]);
  assert.equal(extension.pruneRunFolders(root, 0, now + 400 * day), 0, "0 keeps everything");
  const settings = join(root, "settings.json");
  writeFileSync(settings, JSON.stringify({ keepRunsDays: 7 }));
  assert.equal(extension.readKeepDays(settings), 7);
  writeFileSync(settings, JSON.stringify({ keepRunsDays: -1 }));
  assert.equal(extension.readKeepDays(settings), 30);
});

/** Makes `directory` a Git repository with shared.txt and carried.txt committed. */
function gitRepo(directory) {
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd: directory, encoding: "utf8" });
  git("init", "-q");
  writeFileSync(join(directory, "shared.txt"), "base\n");
  writeFileSync(join(directory, "carried.txt"), "committed\n");
  git("add", ".");
  git("commit", "-qm", "initial");
  return git;
}

test("worktree arguments point parent tools at the worktree", () => {
  const worktree = { path: "/runs/1/worktree", checkout: "/repo" };
  const cwd = "/runs/1/worktree/pkg";
  const args = (tool, input) => extension.worktreeArgs(tool, input, worktree, cwd);
  assert.deepEqual(args("read", { path: "src/a.ts", offset: 2 }), { path: "/runs/1/worktree/pkg/src/a.ts", offset: 2 });
  assert.deepEqual(args("edit", { path: "../b.ts" }), { path: "/runs/1/worktree/b.ts" });
  assert.deepEqual(args("read", { path: "@types/x.d.ts" }), { path: "/runs/1/worktree/pkg/@types/x.d.ts" }, "a leading @ is part of the name");
  assert.deepEqual(args("write", { path: "/repo/pkg/c.ts", content: "x" }), { path: "/runs/1/worktree/pkg/c.ts", content: "x" });
  assert.deepEqual(args("write", { path: "/repo" }), { path: "/runs/1/worktree" });
  assert.deepEqual(args("read", { path: "/repository/d.ts" }), { path: "/repository/d.ts" }, "a sibling of the checkout is outside it");
  assert.deepEqual(args("read", { path: "/etc/hosts" }), { path: "/etc/hosts" });
  assert.deepEqual(args("read", { path: "~/notes.md" }), { path: join(homedir(), "notes.md") });
  assert.deepEqual(args("grep", { pattern: "x" }), { pattern: "x", path: cwd }, "a search with no path searches the worktree");
  assert.deepEqual(args("bash", { command: "npm test", timeout: 5 }), { command: "cd '/runs/1/worktree/pkg' && {\nnpm test\n}", timeout: 5 });
  assert.equal(extension.worktreeArgs("bash", { command: "ls" }, worktree, "/tmp/it's here").command, `cd '/tmp/it'\\''s here' && {\nls\n}`);
  // Everything runs as one group after cd: nothing after `&` or a failed cd reaches the checkout.
  const sandbox = fixture();
  const ran = execFileSync("bash", ["-c", extension.worktreeArgs("bash", { command: "sleep 0 & pwd" }, worktree, sandbox).command], { encoding: "utf8" });
  assert.equal(realpathSync(ran.trim()), realpathSync(sandbox));
  assert.throws(() => execFileSync("bash", ["-c", extension.worktreeArgs("bash", { command: "echo ran" }, worktree, join(sandbox, "missing")).command], { stdio: "pipe" }));
  const custom = { path: "relative", query: "q" };
  assert.equal(args("fixture_mcp", custom), custom, "other tools pass through unchanged");
  // A symlinked spelling of the checkout still maps into the worktree, and writes outside it are refused.
  const root = fixture();
  mkdirSync(join(root, "repo")); mkdirSync(join(root, "tree"));
  symlinkSync(join(root, "repo"), join(root, "link"));
  const real = { path: join(root, "tree"), checkout: realpathSync(join(root, "repo")) };
  assert.equal(extension.worktreeArgs("write", { path: join(root, "link", "f.ts") }, real, real.path).path, join(real.path, "f.ts"));
  assert.throws(() => extension.assertInWorktree("write", { path: join(root, "elsewhere.ts") }, real), /outside the worktree is not allowed/);
  symlinkSync(join(root, "repo"), join(root, "tree", "escape"));
  assert.throws(() => extension.assertInWorktree("edit", { path: join(root, "tree", "escape", "f.ts") }, real), /outside the worktree/);
  extension.assertInWorktree("write", { path: join(root, "tree", "new", "f.ts") }, real);
  extension.assertInWorktree("read", { path: "/etc/hosts" }, real);
});

test("worktree isolation is refused for read-only agents and outside a Git repository", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  try {
    await assert.rejects(manage(h, { action: "start", name: "reader", purpose: "Read", isolation: "worktree" }), /for writable agents/);
    await assert.rejects(manage(h, { action: "start", agents: [{ name: "reader", purpose: "Read", isolation: "worktree" }] }), /for writable agents/);
    await command(h, "--worktree builder: Write a file");
    assert.match(h.notifications.at(-1).message, /needs a Git repository, and .* is not inside one/);
    assert.deepEqual(extension.parseStartCommand("--worktree fix: it"), { name: "fix", purpose: "it", pr: false, readOnly: false, isolation: "worktree" });
    assert.equal(service.requests.length, 0);
    assert.equal(h.startupMessages.length, 0);
  } finally { await h.close(); }
});

test("worktree writers run at once on their own branches, then apply, conflict and discard", async () => {
  const service = await modelServer("success", { writes: true });
  const h = commandHarness(service);
  try {
    savedSession(h);
    const git = gitRepo(h.context.cwd);
    // Uncommitted tracked changes are carried into each worktree; untracked files are not.
    writeFileSync(join(h.context.cwd, "carried.txt"), "uncommitted\n");
    writeFileSync(join(h.context.cwd, "untracked.txt"), "local only\n");
    await command(h, "--worktree alpha: GATE-pair WRITE-alpha");
    await command(h, "--worktree beta: GATE-pair WRITE-beta");
    await waitFor(() => service.requests.length === 2);
    assert.deepEqual((await manage(h, { action: "list" })).map((run) => run.state), ["running", "running"], "both writers are live at once");
    // Worktree writers leave the single shared-checkout writer slot free.
    const parentContext = h.parent.extensionRunner.createToolContext("shared", undefined);
    await assert.rejects(manage(h, { action: "start", agents: [{ name: "a", purpose: "Edit", readOnly: false }, { name: "b", purpose: "Edit", readOnly: false }] }, parentContext), /Only one writable agent without isolation/);
    const shared = await manage(h, { action: "start", name: "shared", purpose: "GATE-pair inspect", readOnly: false }, parentContext);
    await assert.rejects(manage(h, { action: "start", name: "another", purpose: "Edit", readOnly: false }, parentContext), /already active/);
    service.open("pair");
    await waitFor(() => h.reports.length === 3);
    assert.equal((await manage(h, { action: "status", id: shared.id })).worktree, undefined);
    assert.ok(h.parentCalls.includes("write"), "edits go through the parent's checked tools");
    const [alpha, beta] = [await manage(h, { action: "status", id: 1 }), await manage(h, { action: "status", id: 2 })];
    assert.deepEqual([alpha.state, beta.state], ["done", "done"]);
    assert.match(alpha.worktree.branch, /^mini-agents\/1-alpha-[0-9a-f]{6}$/);
    assert.match(beta.worktree.branch, /^mini-agents\/2-beta-[0-9a-f]{6}$/);
    const [alphaBranch, betaBranch] = [alpha.worktree.branch, beta.worktree.branch];
    assert.equal(readFileSync(join(alpha.worktree.path, "carried.txt"), "utf8"), "uncommitted\n");
    assert.equal(existsSync(join(alpha.worktree.path, "untracked.txt")), false);
    assert.equal(git("show", `${alphaBranch}:shared.txt`), "alpha\n");
    assert.equal(git("show", `${betaBranch}:shared.txt`), "beta\n");
    assert.equal(git("log", "-1", "--format=%s", alphaBranch).trim(), "mini-agent #1: alpha");
    assert.equal(readFileSync(join(h.context.cwd, "shared.txt"), "utf8"), "base\n", "the launch checkout is untouched");
    assert.deepEqual(git("diff", "--name-only", `${alpha.worktree.base}..${alphaBranch}`).trim().split("\n"), ["shared.txt"], "carried changes are in the base, not the agent's work");
    const prompt = JSON.stringify(service.requests.find((request) => JSON.stringify(request).includes("named alpha")));
    assert.match(prompt, /isolated Git worktree/);
    assert.match(prompt, /Your worktree: .* on branch mini-agents\/\d-[\w-]+/);
    assert.match(prompt, /untracked files were not copied/);
    assert.match(prompt, new RegExp(`Launch directory: ${alpha.worktree.path}`));
    const report = readFileSync(alpha.reportPath, "utf8");
    assert.match(report, /branch `mini-agents\/1-alpha-[0-9a-f]{6}` · worktree `.*` · committed \w+ · untracked files were not carried/);
    assert.match(report, /1 file changed/);
    assert.match(h.reports.find((item) => item.details.id === 1).content, /Worktree: branch `mini-agents\/\d-[\w-]+` · worktree .* 1 file changed/);
    const saved = JSON.parse(readFileSync(join(dirname(alpha.reportPath), "run.json"), "utf8"));
    assert.deepEqual(saved.worktree, alpha.worktree);
    // Apply and discard wait for the run to settle.
    await manage(h, { action: "message", id: 1, message: "GATE-follow WRITE-gamma" });
    await assert.rejects(manage(h, { action: "apply", id: 1 }), /still running/);
    await assert.rejects(manage(h, { action: "discard", id: 1 }), /still running/);
    service.open("follow");
    await waitFor(() => h.reports.length === 4);
    assert.equal(git("show", `${alphaBranch}:shared.txt`), "gamma\n", "a follow-up continues in the same worktree");

    const applying = manage(h, { action: "apply", id: 1 });
    await new Promise((resolve) => setImmediate(resolve)); // past the confirmation, into the apply
    // While it applies, the agent takes no message and no second apply or discard.
    await assert.rejects(manage(h, { action: "message", id: 1, message: "more" }), /being applied/);
    await assert.rejects(manage(h, { action: "discard", id: 1 }), /already being applied/);
    const applied = await applying;
    assert.deepEqual(applied.applied, { files: ["shared.txt"], conflicts: [] });
    assert.equal(readFileSync(join(h.context.cwd, "shared.txt"), "utf8"), "gamma\n");
    assert.equal(readFileSync(join(h.context.cwd, "carried.txt"), "utf8"), "uncommitted\n", "the user's own changes stay");
    assert.equal(git("log", "--format=%s").trim(), "initial", "apply never commits");
    await command(h, "apply 2");
    assert.match(h.notifications.at(-1).message, /Applied #2 beta .*shared\.txt\nConflicts to resolve: shared\.txt/);
    assert.match(readFileSync(join(h.context.cwd, "shared.txt"), "utf8"), /<<<<<<<[\s\S]*gamma[\s\S]*beta/);

    await manage(h, { action: "discard", id: 1 });
    assert.equal(existsSync(alpha.worktree.path), false);
    assert.equal(git("branch", "--list", alphaBranch), "");
    await assert.rejects(manage(h, { action: "apply", id: 1 }), /worktree was discarded/);
    await assert.rejects(manage(h, { action: "message", id: 1, message: "more" }), /worktree is gone/);
    await command(h, "discard 2");
    assert.equal(existsSync(beta.worktree.path), false);
    assert.equal(git("branch", "--list", "mini-agents/*"), "");
  } finally { await h.close(); }
});

test("a saved worktree writer is restored with its worktree fields", async () => {
  const service = await modelServer();
  const h = commandHarness(service);
  let second;
  try {
    h.context.sessionManager = core.SessionManager.create(h.context.cwd, fixture());
    const worktree = { path: join(h.context.cwd, "wt"), branch: "mini-agents/1-saved", base: "abc123", checkout: h.context.cwd };
    mkdirSync(worktree.path);
    writeRecord(h, 1, { options: { readOnly: false, isolation: "worktree" }, worktree });
    second = reloadExtension(h);
    const status = await second.call({ action: "status", id: 1 });
    assert.deepEqual(status.worktree, worktree);
    assert.equal(status.options.isolation, "worktree");
    await assert.rejects(second.call({ action: "apply", id: 2 }), /Unknown/);
    await assert.rejects(second.call({ action: "discard", id: 1 }), /no longer a Git worktree|git worktree remove failed|not a git repository/i);
  } finally { await second?.close(); await h.close(); }
});

test("apply merges with the user's unstaged edits, leaves the index alone, commits pending work and applies each change once", async () => {
  const repo = fixture();
  const git = gitRepo(repo);
  writeFileSync(join(repo, "shared.txt"), "base\nmore\nlines\n");
  git("commit", "-qam", "three lines");
  const worktree = await extension.createWorktree(repo, fixture(), 1, "merge");
  // The user edits line 1 (unstaged) after launch; the agent edits line 3 and leaves it uncommitted, as after a crash.
  writeFileSync(join(repo, "shared.txt"), "USER\nmore\nlines\n");
  writeFileSync(join(worktree.path, "shared.txt"), "base\nmore\nAGENT\n");
  writeFileSync(join(worktree.path, "tool.sh"), "#!/bin/sh\n");
  execFileSync("chmod", ["+x", join(worktree.path, "tool.sh")]);
  assert.equal(await extension.hasUnappliedWork(worktree), true, "uncommitted work counts as unapplied");
  await extension.commitWorktree(worktree, "pending");
  const first = await extension.applyWorktree(worktree);
  assert.deepEqual(first.conflicts, []);
  assert.equal(readFileSync(join(repo, "shared.txt"), "utf8"), "USER\nmore\nAGENT\n");
  assert.ok(statSync(join(repo, "tool.sh")).mode & 0o100, "the executable bit comes through");
  assert.equal(git("diff", "--cached", "--name-only"), "", "the user's index is untouched");
  worktree.applied = first.applied;
  assert.equal(await extension.hasUnappliedWork(worktree), false);
  // A follow-up adds more; the next apply brings only that.
  writeFileSync(join(worktree.path, "later.txt"), "later\n");
  await extension.commitWorktree(worktree, "follow-up");
  const second = await extension.applyWorktree(worktree);
  assert.deepEqual([second.files, second.conflicts], [["later.txt"], []]);
});

test("a worktree commit refuses a worktree that moved to another branch, and a failed setup leaves nothing behind", async () => {
  const repo = fixture();
  const git = gitRepo(repo);
  const worktree = await extension.createWorktree(repo, fixture(), 1, "moved");
  execFileSync("git", ["switch", "-q", "-c", "elsewhere"], { cwd: worktree.path });
  writeFileSync(join(worktree.path, "x.txt"), "x\n");
  await assert.rejects(extension.commitWorktree(worktree, "x"), /not its branch/);
  // Launching from a folder Git doesn't track: the worktree has no copy of it, so nothing is created.
  mkdirSync(join(repo, "untracked"));
  const before = git("branch", "--list", "mini-agents/*");
  await assert.rejects(extension.createWorktree(join(repo, "untracked"), fixture(), 2, "lost"), /not tracked by Git/);
  assert.equal(git("branch", "--list", "mini-agents/*"), before, "no orphan branch");
  assert.equal(git("worktree", "list").trim().split("\n").length, 2, "no orphan worktree");
});

test("discard never deletes a branch that someone recreated after the worktree went away", async () => {
  const repo = fixture();
  const git = gitRepo(repo);
  const worktree = await extension.createWorktree(repo, fixture(), 1, "gone");
  git("worktree", "remove", "--force", worktree.path);
  git("branch", "-D", worktree.branch);
  git("branch", worktree.branch);
  assert.deepEqual(await extension.discardWorktree(worktree), { branchDeleted: false });
  assert.match(git("branch", "--list", worktree.branch), /gone/, "the recreated branch stays");
});

test("run folders with a worktree are never pruned, and finished worktree runs stay listed", () => {
  const root = fixture();
  const old = join(root, "no-record");
  mkdirSync(join(old, "worktree"), { recursive: true });
  utimesSync(old, new Date(0), new Date(0));
  assert.equal(extension.pruneRunFolders(root, 1), 0);
  const runs = new Map(Array.from({ length: 3 }, (_, i) => [i + 1, { id: i + 1, ended: i, job: { state: "done" }, resources: i === 0 ? { worktree: {} } : {} }]));
  assert.deepEqual(extension.pruneRuns(runs, 1).sort(), [2]);
  assert.ok(runs.has(1), "the oldest run has a worktree, so it stays");
});

test("a second apply can change a file the first apply created", async () => {
  const repo = fixture();
  gitRepo(repo);
  const worktree = await extension.createWorktree(repo, fixture(), 1, "grow");
  writeFileSync(join(worktree.path, "new.txt"), "one\n");
  await extension.commitWorktree(worktree, "add");
  worktree.applied = (await extension.applyWorktree(worktree)).applied;
  assert.equal(readFileSync(join(repo, "new.txt"), "utf8"), "one\n");
  writeFileSync(join(worktree.path, "new.txt"), "one\ntwo\n");
  await extension.commitWorktree(worktree, "grow");
  const second = await extension.applyWorktree(worktree);
  assert.deepEqual(second.conflicts, []);
  assert.equal(readFileSync(join(repo, "new.txt"), "utf8"), "one\ntwo\n");
});

test("apply leaves a file you deleted deleted, follows dangling symlinks when containing writes, and works without the worktree folder", async () => {
  const repo = fixture();
  const git = gitRepo(repo);
  const worktree = await extension.createWorktree(repo, fixture(), 1, "edges");
  writeFileSync(join(worktree.path, "shared.txt"), "agent\n");
  writeFileSync(join(worktree.path, "added.txt"), "new\n");
  await extension.commitWorktree(worktree, "edits");
  rmSync(join(repo, "shared.txt"));
  // The worktree folder is gone, but the branch still has the committed work.
  git("worktree", "remove", "--force", worktree.path);
  const result = await extension.applyWorktree(worktree);
  assert.deepEqual(result.conflicts, ["shared.txt"]);
  assert.equal(existsSync(join(repo, "shared.txt")), false, "your deletion stands");
  assert.equal(readFileSync(join(repo, "added.txt"), "utf8"), "new\n");
  // A symlink in the worktree pointing at a file not yet created in the checkout: a write through it is refused.
  const tree = fixture();
  symlinkSync(join(repo, "src", "new.ts"), join(tree, "evil"));
  assert.throws(() => extension.assertInWorktree("write", { path: join(tree, "evil") }, { path: tree }), /outside the worktree/);
});
