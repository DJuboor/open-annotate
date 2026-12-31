/** Names beside the rows of a timeline, which are drawn on a canvas. */

export const FAMILY = '"Hanken Grotesk Variable", system-ui, sans-serif';

/** Without its middle where it is too long: names in a list begin alike and differ at the end. */
export function shortened(ctx: CanvasRenderingContext2D, name: string, room: number): string {
  if (ctx.measureText(name).width <= room) return name;
  const cut = (kept: number) =>
    `${name.slice(0, Math.ceil(kept / 2)).trimEnd()}…${name.slice(name.length - Math.floor(kept / 2)).trimStart()}`;
  let kept = Math.min(name.length - 1, Math.ceil(room / 3)); // no letter is much narrower
  while (kept > 2 && ctx.measureText(cut(kept)).width > room) kept--;
  return cut(kept);
}

/** How wide a column has to be for the longest of these names, within limits. */
export function widthOf(
  names: Iterable<string>,
  font: string,
  beside: number,
  [least, most]: [number, number],
): number {
  const ctx = document.createElement("canvas").getContext("2d")!;
  ctx.font = font;
  let widest = least;
  for (const name of names) {
    widest = Math.max(widest, Math.ceil(ctx.measureText(name).width) + beside);
    if (widest >= most) return most;
  }
  return widest;
}
