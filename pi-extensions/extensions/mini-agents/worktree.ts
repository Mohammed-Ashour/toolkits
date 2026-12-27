/**
 * Git worktrees for writers started with isolation `worktree`: each gets its own checkout and branch in
 * its run folder, so several can edit at once. The parent's tools still do the work; `worktreeArgs`
 * points their arguments at the worktree.
 */
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export interface Worktree {
  /** The worktree's root, `<run folder>/worktree`. */
  path: string;
  branch: string;
  /** Commit the branch's own work starts from: the launch HEAD, plus one commit of carried uncommitted changes. */
  base: string;
  /** Root of the launch checkout. */
  checkout: string;
}

/** Patches that `git apply` reads back, whatever the user's diff settings. */
const DIFF = ["diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/"];

interface GitResult { code: number; stdout: Buffer; stderr: string }
/** Runs git without a shell. Never throws: a failure has a non-zero code and its message in stderr. */
function git(args: string[], cwd: string, input?: Buffer): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = execFile("git", args, { cwd, encoding: "buffer", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } },
      (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr: stderr.toString() || (error?.message ?? "") }));
    child.stdin?.end(input);
  });
}
async function gitOk(args: string[], cwd: string, input?: Buffer): Promise<string> {
  const result = await git(args, cwd, input);
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout.toString();
}

/** The root of the Git checkout holding `cwd`. Throws a clear error outside a repository or before its first commit. */
export function checkoutRoot(cwd: string): string {
  const run = (args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 });
  let prefix: string;
  try { prefix = run(["rev-parse", "--show-prefix"]).trim(); } catch {
    throw new Error(`isolation "worktree" needs a Git repository, and ${cwd} is not inside one.`);
  }
  try { run(["rev-parse", "--verify", "--quiet", "HEAD"]); } catch {
    throw new Error(`isolation "worktree" needs a commit to branch from, and the repository at ${cwd} has none yet.`);
  }
  return prefix ? resolve(cwd, ...prefix.split("/").filter(Boolean).map(() => "..")) : cwd;
}

/** The child's working directory: the launch directory's place in the worktree. */
export const worktreeCwd = (worktree: Worktree, launchCwd: string): string => join(worktree.path, relative(worktree.checkout, launchCwd));

/** `'text'` for a POSIX shell. */
export const shellQuote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

const PATH_TOOLS = new Set(["read", "write", "edit", "grep", "find", "ls"]);
/** These default to the parent's directory when `path` is left out. */
const SEARCH_TOOLS = new Set(["grep", "find", "ls"]);

/**
 * Arguments for a parent-proxied tool call so it acts in the worktree: a relative `path` resolves against
 * `cwd`, an absolute one inside the launch checkout moves to the same place in the worktree, and a bash
 * command first changes to `cwd`. Other tools and paths outside the checkout pass through unchanged.
 */
export function worktreeArgs(tool: string, args: Record<string, unknown>, worktree: Pick<Worktree, "path" | "checkout">, cwd: string): Record<string, unknown> {
  if (tool === "bash") return typeof args.command === "string" ? { ...args, command: `cd ${shellQuote(cwd)} && ${args.command}` } : args;
  if (!PATH_TOOLS.has(tool)) return args;
  if (typeof args.path !== "string") return SEARCH_TOOLS.has(tool) ? { ...args, path: cwd } : args;
  const path = args.path.replace(/^@/, "");
  if (path.startsWith("~")) return args;
  if (!isAbsolute(path)) return { ...args, path: resolve(cwd, path) };
  const inside = relative(worktree.checkout, path);
  return inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside) ? args : { ...args, path: join(worktree.path, inside) };
}

/** Stages everything and commits it, with the repository's identity or a fallback. Returns the short commit, or undefined with nothing to commit. */
async function commitAll(path: string, message: string): Promise<string | undefined> {
  await gitOk(["add", "-A"], path);
  if ((await git(["diff", "--cached", "--quiet"], path)).code === 0) return undefined;
  const identity: string[] = [];
  for (const [key, fallback] of [["user.name", "mini-agents"], ["user.email", "mini-agents@localhost"]]) {
    if ((await git(["config", key!], path)).code !== 0) identity.push("-c", `${key}=${fallback}`);
  }
  // A snapshot for review: no hooks or signing prompts that could block or fail it.
  await gitOk([...identity, "-c", "commit.gpgsign=false", "commit", "--no-verify", "--quiet", "-m", message], path);
  return (await gitOk(["rev-parse", "--short", "HEAD"], path)).trim();
}

/**
 * Creates `<directory>/worktree` on a new branch `mini-agents/<id>-<slug>` from the launch HEAD, then
 * carries the checkout's uncommitted tracked changes over as one commit, which becomes the base, so the
 * branch's diff holds only the agent's work. Untracked files are not carried.
 */
export async function createWorktree(launchCwd: string, directory: string, id: number, name: string): Promise<Worktree> {
  const checkout = checkoutRoot(launchCwd);
  const head = (await gitOk(["rev-parse", "--verify", "HEAD"], checkout)).trim();
  const stem = `mini-agents/${id}-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "agent"}`;
  // Run IDs start again in each main session, so an older branch may already have the name.
  let branch = stem;
  for (let n = 2; (await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], checkout)).code === 0; n++) branch = `${stem}-${n}`;
  const path = join(directory, "worktree");
  await gitOk(["worktree", "add", "--quiet", "-b", branch, path, head], checkout);
  const changes = (await git([...DIFF, "HEAD"], checkout)).stdout;
  if (changes.length) {
    await gitOk(["apply"], path, changes);
    await commitAll(path, `mini-agents: uncommitted changes from ${checkout}`);
  }
  return { path, branch, base: (await gitOk(["rev-parse", "HEAD"], path)).trim(), checkout };
}

/** Commits a settled run's work to its branch. Returns the short commit (undefined for no changes) and `git diff --stat <base>..<branch>`. */
export async function commitWorktree(worktree: Worktree, message: string): Promise<{ commit?: string; stat: string }> {
  const commit = await commitAll(worktree.path, message);
  const stat = (await gitOk(["diff", "--stat", "--no-color", `${worktree.base}..${worktree.branch}`], worktree.path)).trimEnd();
  return { commit, stat };
}

/**
 * Applies the branch's work (`<base>..<branch>`) to the launch checkout with `git apply --3way`, leaving it
 * uncommitted. Returns the files changed and those left with conflict markers; any other failure throws.
 */
export async function applyWorktree(worktree: Worktree): Promise<{ files: string[]; conflicts: string[] }> {
  const range = `${worktree.base}..${worktree.branch}`;
  const files = (await gitOk(["diff", "--name-only", "-z", range], worktree.checkout)).split("\0").filter(Boolean);
  if (!files.length) return { files, conflicts: [] };
  const patch = (await git([...DIFF, range], worktree.checkout)).stdout;
  const result = await git(["apply", "--3way"], worktree.checkout, patch);
  const conflicts = [...result.stderr.matchAll(/^U (.+)$/gm)].map((match) => match[1]!);
  if (result.code !== 0 && !conflicts.length) throw new Error(`git apply failed: ${result.stderr.trim()}`);
  return { files, conflicts };
}

/** Removes the worktree and deletes its branch. A worktree folder already gone is pruned. */
export async function discardWorktree(worktree: Worktree): Promise<void> {
  const removed = await git(["worktree", "remove", "--force", worktree.path], worktree.checkout);
  if (removed.code !== 0) {
    if (existsSync(worktree.path)) throw new Error(`git worktree remove failed: ${removed.stderr.trim()}`);
    await git(["worktree", "prune"], worktree.checkout);
  }
  const deleted = await git(["branch", "-D", worktree.branch], worktree.checkout);
  if (deleted.code !== 0 && (await git(["rev-parse", "--verify", "--quiet", `refs/heads/${worktree.branch}`], worktree.checkout)).code === 0) {
    throw new Error(`git branch -D failed: ${deleted.stderr.trim()}`);
  }
}
