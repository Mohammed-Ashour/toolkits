/**
 * Git worktrees for writers started with isolation `worktree`: each gets its own checkout and branch in
 * its run folder, so several can edit at once. The parent's tools still do the work; `worktreeArgs`
 * points their arguments at the worktree, and `assertInWorktree` keeps writes inside it.
 */
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface Worktree {
  /** The worktree's root, `<run folder>/worktree`. */
  path: string;
  branch: string;
  /** Commit the branch's own work starts from: the launch HEAD, plus one commit of carried uncommitted changes. */
  base: string;
  /** Root of the launch checkout. */
  checkout: string;
  /** The branch commit last applied to the checkout; the next apply brings only what came after it. */
  applied?: string;
}

/** Patches that `git apply` reads back, whatever the user's diff settings. */
const DIFF = ["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/"];
/** No repository hooks run for these automated commands: worktree creation, snapshot commits, merges. */
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

interface GitResult { code: number; stdout: Buffer; stderr: string }
/** Runs git without a shell. Never throws: a failure has a non-zero code and its message in stderr. */
function git(args: string[], cwd: string, input?: Buffer, env: NodeJS.ProcessEnv = {}): Promise<GitResult> {
  return new Promise((done) => {
    const child = execFile("git", [...NO_HOOKS, ...args], { cwd, encoding: "buffer", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", ...env } },
      (error, stdout, stderr) => done({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr: stderr.toString() || (error?.message ?? "") }));
    // git may exit before reading all of a large patch; that shows in its exit code, not as a crash.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}
async function gitOk(args: string[], cwd: string, input?: Buffer, env?: NodeJS.ProcessEnv): Promise<string> {
  const result = await git(args, cwd, input, env);
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout.toString();
}

/**
 * `path` with symlinks resolved, for a path that may not exist yet: its nearest existing folder is
 * resolved, and a symlink whose target doesn't exist yet (where a write would go) is followed too.
 */
function realish(path: string, depth = 0): string {
  let current = resolve(path);
  const rest: string[] = [];
  for (;;) {
    let link = false;
    try { link = lstatSync(current).isSymbolicLink(); } catch { /* missing */ }
    if (link && !existsSync(current) && depth < 40) return join(realish(resolve(dirname(current), readlinkSync(current)), depth + 1), ...rest);
    if (existsSync(current) || dirname(current) === current) break;
    rest.unshift(basename(current));
    current = dirname(current);
  }
  return join(realpathSync(current), ...rest);
}
const within = (root: string, path: string): boolean => {
  const inside = relative(root, path);
  return inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
};

/** The root of the Git checkout holding `cwd`, symlinks resolved. Throws a clear error outside a repository or before its first commit. */
export function checkoutRoot(cwd: string): string {
  const run = (args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 });
  let top: string;
  try { top = run(["rev-parse", "--show-toplevel"]).trim(); } catch {
    throw new Error(`isolation "worktree" needs a Git repository, and ${cwd} is not inside one.`);
  }
  try { run(["rev-parse", "--verify", "--quiet", "HEAD"]); } catch {
    throw new Error(`isolation "worktree" needs a commit to branch from, and the repository at ${cwd} has none yet.`);
  }
  return realpathSync(top);
}

/** The child's working directory: the launch directory's place in the worktree. */
export const worktreeCwd = (worktree: Worktree, launchCwd: string): string => join(worktree.path, relative(worktree.checkout, realish(launchCwd)));

/** `'text'` for a POSIX shell. */
export const shellQuote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

const PATH_TOOLS = new Set(["read", "write", "edit", "grep", "find", "ls"]);
/** The parent tools a worktree writer gets: these can be pointed at the worktree; others could act anywhere. */
export const WORKTREE_TOOLS = new Set([...PATH_TOOLS, "bash"]);
/** These default to the parent's directory when `path` is left out. */
const SEARCH_TOOLS = new Set(["grep", "find", "ls"]);

/**
 * Arguments for a parent-proxied tool call so it acts in the worktree. A relative `path` resolves against
 * `cwd`; a path into the launch checkout (`~`, symlinked spellings included) moves to the same place in
 * the worktree. A bash command runs as one group after changing to `cwd`, so nothing in it, even after
 * `&` or a failed `cd`, runs in the user's checkout.
 */
export function worktreeArgs(tool: string, args: Record<string, unknown>, worktree: Pick<Worktree, "path" | "checkout">, cwd: string): Record<string, unknown> {
  if (tool === "bash") return typeof args.command === "string" ? { ...args, command: `cd ${shellQuote(cwd)} && {\n${args.command}\n}` } : args;
  if (!PATH_TOOLS.has(tool)) return args;
  if (typeof args.path !== "string") return SEARCH_TOOLS.has(tool) ? { ...args, path: cwd } : args;
  const given = args.path === "~" || args.path.startsWith("~/") ? join(homedir(), args.path.slice(1)) : args.path;
  const path = resolve(cwd, given);
  const real = realish(path);
  return within(worktree.checkout, real) ? { ...args, path: join(worktree.path, relative(worktree.checkout, real)) } : { ...args, path };
}

/**
 * Throws when a write or edit would land outside the worktree, following symlinks, so the agent's
 * changes stay on its branch. Reads and searches may look anywhere the parent allows.
 */
export function assertInWorktree(tool: string, args: Record<string, unknown>, worktree: Pick<Worktree, "path">): void {
  if ((tool !== "write" && tool !== "edit") || typeof args.path !== "string") return;
  if (!within(realish(worktree.path), realish(args.path))) {
    throw new Error(`${tool} outside the worktree is not allowed: ${args.path}. Work inside ${worktree.path}.`);
  }
}

/** Throws unless `path` is still the top of a worktree on `branch`, so a commit can't land in another repository or branch. */
async function checkWorktree(worktree: Pick<Worktree, "path" | "branch">): Promise<void> {
  if (!existsSync(worktree.path)) throw new Error(`The worktree ${worktree.path} is gone.`);
  const top = (await git(["rev-parse", "--show-toplevel"], worktree.path)).stdout.toString().trim();
  if (!top || realpathSync(top) !== realpathSync(worktree.path)) throw new Error(`${worktree.path} is no longer its own Git worktree.`);
  const branch = (await git(["symbolic-ref", "--quiet", "--short", "HEAD"], worktree.path)).stdout.toString().trim();
  if (branch !== worktree.branch) throw new Error(`The worktree is on ${branch || "a detached HEAD"}, not its branch ${worktree.branch}.`);
}

/** Stages everything and commits it, with the repository's identity or a fallback. Returns the short commit, or undefined with nothing to commit. */
async function commitAll(worktree: Pick<Worktree, "path" | "branch">, message: string): Promise<string | undefined> {
  await checkWorktree(worktree);
  await gitOk(["add", "-A"], worktree.path);
  if ((await git(["diff", "--cached", "--quiet"], worktree.path)).code === 0) return undefined;
  const identity: string[] = [];
  for (const [key, fallback] of [["user.name", "mini-agents"], ["user.email", "mini-agents@localhost"]]) {
    if ((await git(["config", key!], worktree.path)).code !== 0) identity.push("-c", `${key}=${fallback}`);
  }
  // A snapshot for review: no signing prompts that could block or fail it (hooks are off for all of these commands).
  await gitOk([...identity, "-c", "commit.gpgsign=false", "commit", "--no-verify", "--quiet", "-m", message], worktree.path);
  return (await gitOk(["rev-parse", "--short", "HEAD"], worktree.path)).trim();
}

/**
 * Creates `<directory>/worktree` on a new branch `mini-agents/<id>-<slug>-<random>` from the launch HEAD,
 * then carries the checkout's uncommitted tracked changes over as one commit, which becomes the base, so
 * the branch's diff holds only the agent's work. Untracked files are not carried. A failure removes what
 * was created.
 */
export async function createWorktree(launchCwd: string, directory: string, id: number, name: string): Promise<Worktree> {
  const checkout = checkoutRoot(launchCwd);
  const head = (await gitOk(["rev-parse", "--verify", "HEAD"], checkout)).trim();
  // Run IDs start again in each main session, and sessions run side by side, so a random part keeps names unique.
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "agent";
  const branch = `mini-agents/${id}-${slug}-${randomBytes(3).toString("hex")}`;
  const path = join(directory, "worktree");
  await gitOk(["worktree", "add", "--quiet", "-b", branch, path, head], checkout);
  try {
    const worktree: Worktree = { path: realpathSync(path), branch, base: head, checkout };
    if (!existsSync(worktreeCwd(worktree, launchCwd))) throw new Error(`The launch folder ${launchCwd} is not tracked by Git, so the worktree has no copy of it. Launch from a tracked folder.`);
    const changes = (await git([...DIFF, "HEAD"], checkout)).stdout;
    if (changes.length) {
      await gitOk(["apply", "--whitespace=nowarn"], worktree.path, changes);
      await commitAll(worktree, `mini-agents: uncommitted changes from ${checkout}`);
    }
    worktree.base = (await gitOk(["rev-parse", "HEAD"], worktree.path)).trim();
    return worktree;
  } catch (error) {
    await git(["worktree", "remove", "--force", path], checkout);
    await git(["branch", "-D", branch], checkout);
    throw error;
  }
}

/** Commits the worktree's pending work to its branch. Returns the short commit (undefined for no changes) and the diffstat of what is not applied yet. */
export async function commitWorktree(worktree: Worktree, message: string): Promise<{ commit?: string; stat: string }> {
  const commit = await commitAll(worktree, message);
  const stat = (await gitOk(["diff", "--stat", "--no-color", "--no-renames", `${worktree.applied ?? worktree.base}..${worktree.branch}`], worktree.path)).trimEnd();
  return { commit, stat };
}

/** True when the branch has work not yet applied, or the worktree has changes not yet committed. */
export async function hasUnappliedWork(worktree: Worktree): Promise<boolean> {
  if (!existsSync(worktree.path)) return false;
  const dirty = (await git(["status", "--porcelain"], worktree.path)).stdout.toString().trim().length > 0;
  return dirty || (await git(["diff", "--quiet", `${worktree.applied ?? worktree.base}..${worktree.branch}`], worktree.checkout)).code !== 0;
}

/**
 * Brings the branch's work since the last apply into the launch checkout's working tree with a three-way
 * merge, keeping the user's own uncommitted edits and never touching their index: the patch is applied
 * against a temporary index built from the working tree. Symlinks and file modes come through as Git
 * records them. A file the agent changed that the user has deleted stays deleted. Returns the files
 * changed, those left with conflict markers or skipped as deleted, and the branch commit applied, which
 * the caller saves as the next apply's starting point.
 */
export async function applyWorktree(worktree: Worktree): Promise<{ files: string[]; conflicts: string[]; applied: string }> {
  const tip = (await gitOk(["rev-parse", worktree.branch], worktree.checkout)).trim();
  const start = worktree.applied ?? worktree.base;
  const range = `${start}..${tip}`;
  const files = (await gitOk(["diff", "--name-only", "--no-renames", "-z", range], worktree.checkout)).split("\0").filter(Boolean);
  if (!files.length) return { files, conflicts: [], applied: tip };
  // A file the agent changed that you deleted since is left deleted and reported, never silently brought back.
  const deleted: string[] = [];
  for (const file of files) {
    if (!existsSync(join(worktree.checkout, file)) && (await git(["cat-file", "-e", `${start}:${file}`], worktree.checkout)).code === 0) deleted.push(file);
  }
  const kept = files.filter((file) => !deleted.includes(file));
  if (!kept.length) return { files, conflicts: deleted, applied: tip };
  const patch = (await git([...DIFF, range, "--", ...kept], worktree.checkout)).stdout;
  const scratch = mkdtempSync(join(tmpdir(), "mini-agents-apply-"));
  try {
    // The temporary index matches the working tree, so `--3way` merges with the user's edits as they are.
    const env = { GIT_INDEX_FILE: join(scratch, "index") };
    await gitOk(["read-tree", "HEAD"], worktree.checkout, undefined, env);
    const present = kept.filter((file) => existsSync(join(worktree.checkout, file)));
    // Files an earlier apply created are untracked here, so they are added too (even if ignored).
    if (present.length) await gitOk(["add", "-f", "--", ...present], worktree.checkout, undefined, env);
    const result = await git(["apply", "--3way", "--whitespace=nowarn"], worktree.checkout, patch, env);
    const conflicts = [...result.stderr.matchAll(/^U (.+)$/gm)].map((match) => match[1]!);
    if (result.code !== 0 && !conflicts.length) throw new Error(`git apply failed: ${result.stderr.trim()}`);
    return { files, conflicts: [...conflicts, ...deleted], applied: tip };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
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
    if (existsSync(worktree.path)) throw new Error(`${worktree.path} is no longer a Git worktree of branch ${worktree.branch}; it was left in place.`);
    return { branchDeleted: false };
  }
  const removed = await git(["worktree", "remove", "--force", worktree.path], worktree.checkout);
  if (removed.code !== 0) throw new Error(`git worktree remove failed: ${removed.stderr.trim()}`);
  const deleted = await git(["branch", "-D", worktree.branch], worktree.checkout);
  if (deleted.code !== 0) throw new Error(`git branch -D failed: ${deleted.stderr.trim()}`);
  return { branchDeleted: true };
}
