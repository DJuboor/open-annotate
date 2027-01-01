/**
 * Where the characters of a text stand on the page, and which one is at a point of it. A block of
 * plain text is one piece; formatted text has one for every change of its look.
 */
import type { Range } from "./passage";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Piece extends Range {
  element: HTMLElement;
  /** Missing for a formula, which shows something else than its characters. */
  text?: Text;
}

const CLOSE = 24; // pixels between two pieces of a line: padding of code, the arrow of a link

function pieceOf(element: HTMLElement): Piece {
  const block = element.closest<HTMLElement>("[data-block]")!;
  const from = Number(block.dataset.from);
  const start = from + Number(element.dataset.at);
  const { until } = element.dataset;
  if (until) return { element, start, end: from + Number(until) };
  const text = element.firstChild as Text | null;
  return { element, start, end: start + (text?.length ?? 0), text: text ?? undefined };
}

const piecesIn = (element: Element): Piece[] =>
  Array.from(element.querySelectorAll<HTMLElement>("[data-at]"), pieceOf);

/** The boxes of some characters of a piece in the window, as far as they can be seen. */
function boxesOf({ element, text, start: at }: Piece, { start, end }: Range): DOMRect[] {
  const range = document.createRange();
  if (text) {
    range.setStart(text, Math.max(0, start - at));
    range.setEnd(text, Math.min(text.length, end - at));
  } else range.selectNodeContents(element);
  // The parts of a printed formula, which are as high as what stands in them.
  const printed = text ? [] : [...element.querySelectorAll(".katex-base")];
  const boxes = printed.length
    ? printed.map((part) => part.getBoundingClientRect())
    : [...range.getClientRects()];
  // Wide code, tables and formulas scroll by themselves.
  const scroller = element.closest("pre, table, .katex-display") ?? element.firstElementChild;
  if (!scroller || scroller.scrollWidth <= scroller.clientWidth + 1) return boxes;
  const view = scroller.getBoundingClientRect();
  return boxes.map((box) => {
    const left = Math.max(box.left, view.left);
    return new DOMRect(left, box.top, Math.min(box.right, view.right) - left, box.height);
  });
}

/** The boxes around some words, one per line, relative to the element of their block. */
export function measure(block: HTMLElement, range: Range): Rect[] {
  const origin = block.getBoundingClientRect();
  const rects: Rect[] = [];
  for (const piece of piecesIn(block)) {
    if (piece.start >= range.end || piece.end <= range.start) continue;
    let near = CLOSE;
    for (const box of boxesOf(piece, range)) {
      if (box.width < 1) continue;
      const [x, y] = [box.left - origin.left, box.top - origin.top];
      const last = rects.at(-1);
      // Texts that mix directions or looks give several boxes for one line.
      const isSameLine =
        last && y < last.y + last.h / 2 + 4 && y + box.height > last.y + last.h / 2 - 4;
      const gap = last && Math.max(x - last.x - last.w, last.x - x - box.width);
      if (isSameLine && gap! <= near) {
        const [right, bottom] = [
          Math.max(last.x + last.w, x + box.width),
          Math.max(last.y + last.h, y + box.height),
        ];
        last.x = Math.min(last.x, x);
        last.y = Math.min(last.y, y);
        last.w = right - last.x;
        last.h = bottom - last.y;
      } else rects.push({ x, y, w: box.width, h: box.height });
      near = 1;
    }
  }
  return rects;
}

/** The line before the first character of some words, or behind the last one, as measure says it. */
export function caretAt(block: HTMLElement, unit: number, side: "start" | "end"): Rect | null {
  const piece = piecesIn(block).find(({ start, end }) =>
    side === "start" ? start <= unit && unit < end : start < unit && unit <= end,
  );
  if (!piece) return null;
  if (!piece.text) {
    const box = measure(block, piece).at(side === "start" ? 0 : -1);
    return box ? { ...box, x: side === "start" ? box.x : box.x + box.w, w: 0 } : null;
  }
  const at = document.createRange();
  at.setStart(piece.text, unit - piece.start);
  let box = at.getBoundingClientRect();
  if (side === "start") {
    // Between two lines the browser says the end of the first one.
    at.setEnd(piece.text, at.startOffset + 1);
    const letter = [...at.getClientRects()].at(-1);
    if (letter && letter.top > box.top + box.height / 2) box = letter;
  }
  const origin = block.getBoundingClientRect();
  return { x: box.left - origin.left, y: box.top - origin.top, w: 0, h: box.height };
}

/** The place in a text at a point of the window. */
export function placeAt(x: number, y: number): { part: string; unit: number } | null {
  const caret = document.caretPositionFromPoint?.(x, y);
  if (caret) return placeOf(caret.offsetNode, caret.offset);
  const range = document.caretRangeFromPoint?.(x, y); // Safari before 26
  return range ? placeOf(range.startContainer, range.startOffset) : null;
}

/** The place in a text that a selection of the browser starts or ends at. */
export function placeOf(node: Node, offset: number): { part: string; unit: number } | null {
  const element = node instanceof Element ? node : node.parentElement;
  const host = element?.closest<HTMLElement>("[data-text]");
  const part = host?.dataset.text;
  if (!host || part === undefined) return null;
  const inside = element!.closest<HTMLElement>("[data-at]");
  if (inside) {
    const { text, start, end } = pieceOf(inside);
    // A character inside of a formula stands for all of it.
    if (!text) return { part, unit: Math.min(start + 1, end) };
    return { part, unit: node === text ? start + offset : offset > 0 ? end : start };
  }
  // Between pieces, such as behind a list: where the next one starts.
  const point = document.createRange();
  point.setStart(node, offset);
  const all = [...host.querySelectorAll<HTMLElement>("[data-at]")];
  const next = all.find((e) => point.comparePoint(e, 0) >= 0);
  if (next) return { part, unit: pieceOf(next).start };
  const last = all.at(-1);
  return last ? { part, unit: pieceOf(last).end } : null;
}
