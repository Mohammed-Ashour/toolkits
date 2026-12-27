/**
 * Git worktrees for writers started with isolation `worktree`: each gets its own checkout and branch in
 * its run folder, so several can edit at once. The parent's tools still do the work; `worktreeArgs`
 * points their arguments at the worktree.
 */
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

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
/** No repository hooks run for these automated commands: worktree creation, snapshot commits, merges. */
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];
/** Runs git without a shell. Never throws: a failure has a non-zero code and its message in stderr. */
function git(args: string[], cwd: string, input?: Buffer): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = execFile("git", [...NO_HOOKS, ...args], { cwd, encoding: "buffer", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } },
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

/**
 * Throws when a write or edit would land outside the worktree, following symlinks, so the agent's
 * changes stay on its branch. Reads and searches may look anywhere the parent allows.
 */
export function assertInWorktree(tool: string, args: Record<string, unknown>, worktree: Pick<Worktree, "path">): void {
  if ((tool !== "write" && tool !== "edit") || typeof args.path !== "string") return;
  const real = (path: string): string => {
    let current = resolve(path);
    const rest: string[] = [];
    // A file the write creates doesn't exist yet: resolve its nearest existing folder.
    while (!existsSync(current) && dirname(current) !== current) { rest.unshift(current.slice(dirname(current).length + 1)); current = dirname(current); }
    return join(realpathSync(current), ...rest);
  };
  const root = real(worktree.path);
  const inside = relative(root, real(args.path));
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new Error(`${tool} outside the worktree is not allowed: ${args.path}. Work inside ${worktree.path}.`);
  }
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
 * Creates `<directory>/worktree` on a new branch `mini-agents/<id>-<slug>-<random>` from the launch HEAD, then
 * carries the checkout's uncommitted tracked changes over as one commit, which becomes the base, so the
 * branch's diff holds only the agent's work. Untracked files are not carried.
 */
export async function createWorktree(launchCwd: string, directory: string, id: number, name: string): Promise<Worktree> {
  const checkout = checkoutRoot(launchCwd);
  const head = (await gitOk(["rev-parse", "--verify", "HEAD"], checkout)).trim();
  // Run IDs start again in each main session, and sessions run side by side, so a random part keeps names unique.
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "agent";
  const branch = `mini-agents/${id}-${slug}-${randomBytes(3).toString("hex")}`;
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

/** A file's bytes at a commit, or undefined when it doesn't exist there. */
async function blob(rev: string, path: string, cwd: string): Promise<Buffer | undefined> {
  const result = await git(["show", `${rev}:${path}`], cwd);
  return result.code === 0 ? result.stdout : undefined;
}

/**
 * Brings the branch's work (`<base>..<branch>`) into the launch checkout's working tree, file by file
 * with a three-way merge against what is there now, so the user's own uncommitted edits are kept and the
 * index is never touched. A file that can't merge cleanly gets conflict markers (or, if binary or deleted
 * on one side, is left as it is) and is listed in `conflicts`.
 */
export async function applyWorktree(worktree: Worktree): Promise<{ files: string[]; conflicts: string[] }> {
  const range = `${worktree.base}..${worktree.branch}`;
  const listed = (await gitOk(["diff", "--name-status", "--no-renames", "-z", range], worktree.checkout)).split("\0").filter(Boolean);
  const binary = new Set((await gitOk(["diff", "--numstat", "--no-renames", "-z", range], worktree.checkout)).split("\0")
    .filter((entry) => entry.startsWith("-\t-\t")).map((entry) => entry.slice(4)));
  const files: string[] = [];
  const conflicts: string[] = [];
  const scratch = mkdtempSync(join(tmpdir(), "mini-agents-apply-"));
  try {
    for (let i = 0; i + 1 < listed.length; i += 2) {
      const file = listed[i + 1]!;
      files.push(file);
      const target = join(worktree.checkout, file);
      const [base, theirs] = await Promise.all([blob(worktree.base, file, worktree.checkout), blob(worktree.branch, file, worktree.checkout)]);
      const ours = existsSync(target) ? readFileSync(target) : undefined;
      if (ours && theirs && ours.equals(theirs)) continue;
      // Unchanged here since launch: take the agent's version as is.
      if (base ? ours?.equals(base) : !ours) {
        if (theirs) { mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, theirs); } else if (ours) unlinkSync(target);
        continue;
      }
      if (!ours || !theirs || binary.has(file)) { conflicts.push(file); continue; }
      const paths = ["ours", "base", "theirs"].map((name) => join(scratch, name));
      writeFileSync(paths[0]!, ours); writeFileSync(paths[1]!, base ?? ""); writeFileSync(paths[2]!, theirs);
      const merged = await git(["merge-file", "-p", "-L", "yours", "-L", "launch", "-L", `${worktree.branch}`, ...paths], worktree.checkout);
      if (merged.code < 0 || merged.code > 127) throw new Error(`git merge-file failed for ${file}: ${merged.stderr.trim()}`);
      writeFileSync(target, merged.stdout);
      if (merged.code > 0) conflicts.push(file);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return { files, conflicts };
}

/** True when Git still has `worktree` registered at its path, on its branch. */
async function registered(worktree: Worktree): Promise<boolean> {
  const list = (await git(["worktree", "list", "--porcelain", "-z"], worktree.checkout)).stdout.toString().split("\0\0");
  const real = (path: string): string => { try { return realpathSync(path); } catch { return resolve(path); } };
  return list.some((block) => {
    const fields = block.split("\0");
    return fields.includes(`branch refs/heads/${worktree.branch}`) && fields.some((field) => field.startsWith("worktree ") && real(field.slice(9)) === real(worktree.path));
  });
}

/**
 * Removes the worktree and deletes its branch, but only while Git still has that worktree on that branch:
 * a branch of the same name that someone recreated is never deleted. Returns whether the branch was deleted.
 */
export async function discardWorktree(worktree: Worktree): Promise<{ branchDeleted: boolean }> {
  if (!(await registered(worktree))) {
    await git(["worktree", "prune"], worktree.checkout);
    if (existsSync(worktree.path)) throw new Error(`${worktree.path} is no longer a Git worktree of branch ${worktree.branch}; it was left in place.`);
    return { branchDeleted: false };
  }
  const removed = await git(["worktree", "remove", "--force", worktree.path], worktree.checkout);
  if (removed.code !== 0) throw new Error(`git worktree remove failed: ${removed.stderr.trim()}`);
  const deleted = await git(["branch", "-D", worktree.branch], worktree.checkout);
  if (deleted.code !== 0) throw new Error(`git branch -D failed: ${deleted.stderr.trim()}`);
  return { branchDeleted: true };
}
