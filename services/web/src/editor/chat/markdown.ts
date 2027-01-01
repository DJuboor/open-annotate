/** Cutting long texts, so that their beginning shows at once, and reading what Markdown shows. */
import type { Place } from "@/ui/places";
import { placesIn } from "@/ui/Rendered";
import { Passage } from "../text/passage";

const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * Cuts long Markdown where a new block begins, so that it can be drawn a piece at a time.
 * Never inside of code, and not before lines that may belong to a list above.
 */
export function pieces(text: string, size = 4000): string[] {
  if (text.length <= size * 1.5) return [text];
  const found: string[] = [];
  let [start, at] = [0, 0];
  let fence: string | null = null;
  let blank = false;
  for (const line of text.split("\n")) {
    const mark = FENCE.exec(line)?.[1];
    const starts = !fence && blank && !/^(\s|[-*+] |\d+[.)] |$)/.test(line);
    if ((starts && at - start >= size) || (!fence && at - start >= size * 5)) {
      found.push(text.slice(start, at));
      start = at;
    }
    if (mark && (fence ? mark.startsWith(fence) : true)) fence = fence ? null : mark;
    blank = !line.trim();
    at += line.length + 1;
  }
  found.push(text.slice(start));
  return found;
}

/** What the page shows of some Markdown, for marking words in it. */
export function formatted(source: string): Passage {
  const markdown = pieces(source);
  const places: Place[] = [];
  const blocks = [0];
  let text = "";
  let from = 0;
  for (const piece of markdown) {
    const start = text.length;
    for (const place of placesIn(piece)) {
      const at = start + place.at;
      text = text.padEnd(at, "\n") + place.text;
      places.push({ ...place, at, from: from + place.from, to: from + place.to });
    }
    text += "\n"; // the next piece begins with another block
    blocks.push(text.length);
    from += piece.length;
  }
  return new Passage(text, null, { markdown, blocks, places });
}

/** Cuts plain text at the ends of lines. */
export function linesOf(text: string, size = 4000): string[] {
  const found: string[] = [];
  let start = 0;
  while (text.length - start > size * 1.5) {
    const end = text.indexOf("\n", start + size);
    if (end < 0) break;
    found.push(text.slice(start, end + 1));
    start = end + 1;
  }
  found.push(text.slice(start));
  return found;
}
