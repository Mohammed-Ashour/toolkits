#!/usr/bin/env node
/**
 * Times the pieces of one child start: a model runtime, the resource loader and the session.
 * Uses a temporary agent directory holding a copy of the user's model catalog (no credentials),
 * so nothing under ~/.pi is written. `REPEAT=5 node bench/startup.mjs`
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const REPEAT = Number(process.env.REPEAT || 5);
const binary = process.env.PI_BIN || (process.env.PATH || "").split(":").map((d) => join(d, "pi")).find(existsSync);
let host = process.env.PI_PACKAGE_DIR || dirname(realpathSync(binary));
while (!existsSync(join(host, "dist/index.js"))) host = dirname(host);
const real = join(homedir(), ".pi", "agent");
const temporary = mkdtempSync(join(tmpdir(), "mini-agents-startup-"));
const agentDir = join(temporary, "agent");
mkdirSync(agentDir);
for (const file of ["models-store.json", "AGENTS.md"]) if (existsSync(join(real, file))) copyFileSync(join(real, file), join(agentDir, file));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
const core = await import(pathToFileURL(join(host, "dist/index.js")));

const skillLoader = new core.DefaultResourceLoader({ cwd: process.cwd(), agentDir: real, settingsManager: core.SettingsManager.inMemory({}),
  noExtensions: true, noPromptTemplates: true, noThemes: true });
await skillLoader.reload();
const skills = skillLoader.getSkills().skills;

const time = async (fn) => { const t = performance.now(); const value = await fn(); return [performance.now() - t, value]; };
const rows = [];
let shared;
for (let i = 0; i < REPEAT; i++) {
  const [runtimeMs, runtime] = await time(() => core.ModelRuntime.create());
  shared ??= runtime;
  const settings = core.SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const loader = new core.DefaultResourceLoader({ cwd: process.cwd(), agentDir, settingsManager: settings,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, skillsOverride: () => ({ skills, diagnostics: [] }),
    appendSystemPrompt: ["child instructions"] });
  const [loaderMs] = await time(() => loader.reload());
  const model = shared.getAvailable?.()[0] ?? core.getModel?.("anthropic", "claude-sonnet-4-5");
  const [sessionMs, result] = await time(async () => {
    const created = await core.createAgentSession({ cwd: process.cwd(), model, modelRuntime: shared, resourceLoader: loader, settingsManager: settings,
      sessionManager: core.SessionManager.inMemory(process.cwd()), thinkingLevel: "off", tools: ["read", "grep", "find", "ls"] });
    await created.session.bindExtensions({ mode: "print" });
    return created;
  });
  rows.push({ runtimeMs, loaderMs, sessionMs, systemPromptChars: result.session.systemPrompt?.length });
  result.session.dispose();
}
const median = (key) => +rows.map((r) => r[key]).sort((a, b) => a - b)[Math.floor(rows.length / 2)].toFixed(1);
console.log(JSON.stringify({ repeat: REPEAT, skills: skills.length, runtimeMs: median("runtimeMs"), loaderMs: median("loaderMs"),
  sessionMs: median("sessionMs"), firstRuntimeMs: +rows[0].runtimeMs.toFixed(1), systemPromptChars: rows[0].systemPromptChars }));
rmSync(temporary, { recursive: true, force: true });
process.exit(0);
