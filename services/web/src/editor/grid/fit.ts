/** Which projects can be answered with many items on one page, and how that page is laid out. */
import type { Schemas } from "@/api/client";
import { checkable } from "@/pages/projects/objects/checkable";
import { choicesOf } from "../panels/answerKeys";
import type { Question } from "../types";

type ProjectLike = Pick<Schemas["ProjectDetail"], "modality" | "label_schema">;

const fits = (q: Question): boolean =>
  (q.scope ?? "item") === "item" && !q.explain && choicesOf(q).length > 0;

/** The questions that can be answered on the page. */
export const gridQuestions = (schema: ProjectLike["label_schema"]): Question[] =>
  (schema.questions ?? []).filter(fits);

/** Why a project cannot be answered on one page; null when it can. Say it as it is. */
export function whyNoGrid({ modality, label_schema: schema }: ProjectLike): string | null {
  if (modality !== "image" && modality !== "text")
    return "Only images and texts can be judged from a small preview.";
  if (checkable({ modality, label_schema: schema }).length)
    return "Its pictures need labels drawn, which takes the editor. What a model found in them has a page of its own.";
  if (schema.classes?.length) return "Its items need labels drawn or marked, not only answers.";
  const questions = schema.questions ?? [];
  const odd = questions.find((q) => q.required && !fits(q));
  if (odd)
    return `“${odd.title}” has to be answered too, and it does not have fixed answers to choose from.`;
  if (!questions.some(fits)) return "This project asks no question with fixed answers.";
  return null;
}

/** How the wall is divided. All of it is in sight, so nobody has to scroll. */
export interface Wall {
  readonly columns: number;
  readonly rows: number;
}

const MOST_TILES = 60; // each of them is reserved for the person who sees it
const NARROWEST = 92; // pixels

/** Every wall that fills an area, from the largest tiles to the smallest. */
export function wallsFor(width: number, height: number, ratio: number): Wall[] {
  const walls: Wall[] = [];
  for (let columns = 2; columns === 2 || width / columns >= NARROWEST; columns++) {
    const rows = Math.max(1, Math.round(height / (width / columns / ratio)));
    if (walls.length && columns * rows > MOST_TILES) break;
    walls.push({ columns, rows });
  }
  return walls;
}

/** The tile at a place on the wall, from 0 to 1 in both directions. Tiles go on past the edge. */
export function tileAt({ columns, rows }: Wall, x: number, y: number): number {
  const inside = (v: number, n: number) => Math.min(n - 1, Math.max(0, Math.floor(v * n)));
  return inside(y, rows) * columns + inside(x, columns);
}

/** Every tile on the way between two places, so that a quick sweep leaves none out. */
export function tilesAlong(
  wall: Wall,
  from: readonly [x: number, y: number],
  to: readonly [x: number, y: number],
): number[] {
  const [dx, dy] = [to[0] - from[0], to[1] - from[1]];
  const steps = Math.ceil(Math.max(Math.abs(dx) * wall.columns, Math.abs(dy) * wall.rows) * 4) || 1;
  const found = new Set<number>();
  for (let i = 0; i <= steps; i++)
    found.add(tileAt(wall, from[0] + (dx * i) / steps, from[1] + (dy * i) / steps));
  return [...found];
}

/** The tiles in the rectangle between two tiles. */
export function between(a: number, b: number, columns: number, count: number): number[] {
  const [left, right] = [a % columns, b % columns].sort((x, y) => x - y) as [number, number];
  const [top, bottom] = [Math.floor(a / columns), Math.floor(b / columns)].sort(
    (x, y) => x - y,
  ) as [number, number];
  const found = [];
  for (let i = 0; i < count; i++) {
    const [row, column] = [Math.floor(i / columns), i % columns];
    if (row >= top && row <= bottom && column >= left && column <= right) found.push(i);
  }
  return found;
}
