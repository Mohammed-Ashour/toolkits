/**
 * Perspectives and context levels: how a mini-agent looks at its task and how much of the main
 * session it starts with. Pure functions, no Pi imports.
 */

/**
 * What a child starts with besides its task and the launch checkout:
 * - `none`: nothing else, so it forms its own view from the code;
 * - `project` (default): the project's AGENTS.md files and any skills the caller names;
 * - `conversation`: `project` plus the main session's recent conversation.
 */
export type ContextLevel = "none" | "project" | "conversation";
export const CONTEXT_LEVELS: readonly ContextLevel[] = ["none", "project", "conversation"];

/** Built-in perspectives. Each is a way of looking, not a task: the purpose still says what to do. */
export const PERSPECTIVES: Readonly<Record<string, string>> = {
  skeptic: "Assume the obvious explanation and the claims in the task may be wrong. Look for evidence against them, and say what would change your mind.",
  security: "Think like an attacker. Follow untrusted input across trust boundaries; look for injection, missing authorization, unsafe defaults, secrets and data leaks.",
  maintainer: "You will own this code for years. Judge readability, coupling, naming, error handling and tests by the cost of the next change.",
  newcomer: "You have never seen this project. Note where code, names or docs are confusing or assume knowledge, and what a newcomer would get wrong.",
  user: "Take the side of the person using the software. Judge behaviour, defaults, error messages and edge cases by what they would expect.",
  performance: "Look for work that grows with input size: hot paths, repeated I/O, needless allocation, blocking calls and missing caching.",
  tester: "Look for behaviour no test pins down: edge cases, error paths and interactions. Name the concrete test that would catch each gap.",
};

/** Longest free-text perspective accepted. */
export const MAX_PERSPECTIVE = 600;

export interface Perspective {
  /** Short label for the widget and notices: the built-in name, or `custom`. */
  label: string;
  instructions: string;
}

/**
 * A built-in name (any case) or free text describing the viewpoint. Empty means none. Throws for text
 * over MAX_PERSPECTIVE characters, so a misplaced task description fails the start instead of hiding there.
 */
export function resolvePerspective(value: string | undefined): Perspective | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  const name = text.toLowerCase();
  if (Object.hasOwn(PERSPECTIVES, name)) return { label: name, instructions: PERSPECTIVES[name]! };
  if (text.length > MAX_PERSPECTIVE) throw new Error(`A perspective is at most ${MAX_PERSPECTIVE} characters; put the task in purpose.`);
  return { label: "custom", instructions: text };
}

/** The context level from a call or flag. Undefined means `project`. Throws for anything else. */
export function parseContext(value: unknown): ContextLevel {
  if (value === undefined) return "project";
  if (typeof value === "string" && (CONTEXT_LEVELS as readonly string[]).includes(value)) return value as ContextLevel;
  throw new Error(`context must be one of ${CONTEXT_LEVELS.join(", ")}.`);
}

/**
 * The named skills, in the caller's order. `*` selects all. Throws naming any skill the main session
 * does not have, so a typo fails the start rather than silently dropping a workflow.
 */
export function selectSkills<T extends { name: string }>(available: readonly T[], names: readonly string[] | undefined): T[] {
  if (!names?.length) return [];
  if (names.includes("*")) return [...available];
  const missing = names.filter((name) => !available.some((skill) => skill.name === name));
  if (missing.length) throw new Error(`Unknown skill: ${missing.join(", ")}. Available: ${available.map((skill) => skill.name).join(", ") || "none"}.`);
  return names.map((name) => available.find((skill) => skill.name === name)!);
}
