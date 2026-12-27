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

/** Longest perspective accepted. */
export const MAX_PERSPECTIVE = 600;
/** Longest label shown in the widget and notices. */
const LABEL_WIDTH = 16;

export interface Perspective {
  /** Short label for the widget and notices: the perspective's first words. */
  label: string;
  instructions: string;
}

/** The first words of the perspective, cut at a word break to fit the label width. */
export function perspectiveLabel(text: string): string {
  const words = text.replace(/\s+/g, " ").trim().split(" ");
  let label = words[0]!.slice(0, LABEL_WIDTH);
  for (const word of words.slice(1)) {
    if (label.length + 1 + word.length > LABEL_WIDTH) break;
    label += ` ${word}`;
  }
  return label;
}

/**
 * The viewpoint the caller describes, in their own words. Empty means none. Throws for text over
 * MAX_PERSPECTIVE characters, so a misplaced task description fails the start instead of hiding there.
 */
export function resolvePerspective(value: string | undefined): Perspective | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (text.length > MAX_PERSPECTIVE) throw new Error(`A perspective is at most ${MAX_PERSPECTIVE} characters; put the task in purpose.`);
  return { label: perspectiveLabel(text), instructions: text };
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
