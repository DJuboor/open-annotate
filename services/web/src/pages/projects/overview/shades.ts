/** Colors for the answers to a question, where the label schema gives them none. */
import type { Schemas } from "@/api/client";

const shade = (of: string, share: number) =>
  `color-mix(in oklab, var(--${of}) ${Math.round(share * 100)}%, var(--canvas))`;

/**
 * One color from strong to light. A scale gets stronger towards its high end, and a comparison
 * goes from one color over gray to another.
 */
export function colorsOf(
  question: Schemas["Question"],
  answers: { id: string; color: string | null; count: number }[],
): string[] {
  // Alone in its bar, a pale shade would look like an empty one.
  const isOnly = answers.filter((a) => a.count).length === 1;
  const last = Math.max(answers.length - 1, 1);
  const GRAY = shade("ink-4", 0.55);
  return answers.map(({ id, color, count }, i) => {
    if (color) return color;
    if (question.type === "boolean") return id === "true" ? "var(--accent)" : GRAY;
    if (isOnly) return count ? "var(--accent)" : GRAY;
    if (question.type === "rating") return shade("accent", 0.22 + 0.78 * (i / last));
    if (question.type === "preference") {
      const by = Number(id);
      if (!by) return GRAY;
      const strength = 0.35 + 0.65 * (Math.abs(by) / (question.max ?? 3));
      return shade(by < 0 ? "accent" : "ink-2", strength);
    }
    return shade("accent", 1 - 0.78 * (i / last));
  });
}
