/** Markdown that is still being written, so that what is drawn never changes its looks again. */

const HIDDEN = 400; // characters that wait for the end of a formula or a link, at most

/**
 * Closes what is open at the end of a text, and holds back what cannot be drawn yet: half a
 * formula, the first line of a table, or a mark such as "-" that may become a list or a line.
 */
export function drawable(text: string): string {
  const fences = text.match(/^ {0,3}(```|~~~)/gm) ?? [];
  if (fences.length % 2) return text.replace(/\n {0,3}[`~]{1,2}$/, ""); // the end of the code
  let start = text.lastIndexOf("\n\n") + 1;
  let block = text.slice(start);

  // A table is one only once the line below its head is complete.
  const table = /(^|\n)(\|[^\n]*)(\n[|:\- ]*)?$/.exec(block);
  if (table && !/\n\s*\|[\s:|-]+\|\s*\n/.test(block)) return text.slice(0, start + table.index);
  // The last line may be the beginning of a list, a heading, code or a line across.
  const mark = /(^|\n)[ \t]*([-*+=_#>`~|]+|\d+[.)]?)[ \t]*$/.exec(block);
  if (mark) block = block.slice(0, mark.index);

  const formula = openFormula(block);
  if (formula >= 0 && block.length - formula < HIDDEN) block = block.slice(0, formula);
  const link = /!?\[[^\]\n]*(\]\([^)\n]*)?$/.exec(block);
  if (link && link[0].length < HIDDEN) block = block.slice(0, link.index);
  start = Math.min(start, text.length);
  return text.slice(0, start) + closed(block);
}

/** Where a formula begins that has no end yet, or -1. */
function openFormula(block: string): number {
  const plain = block.replace(/`[^`\n]*`/g, (code) => " ".repeat(code.length));
  for (const [open, close] of [
    ["$$", "$$"],
    ["\\[", "\\]"],
    ["\\(", "\\)"],
  ] as const) {
    let at = plain.indexOf(open);
    while (at >= 0) {
      const end = plain.indexOf(close, at + 2);
      if (end < 0) return at;
      at = plain.indexOf(open, end + 2);
    }
  }
  // One dollar may be a price, so only what looks like a formula waits.
  const single = /(^|[^\\$\d])\$(?=[^\s$\d])[^$\n]*$/.exec(plain);
  const before = single ? plain.slice(0, single.index + single[1]!.length) : "";
  return single && (before.match(/\$/g)?.length ?? 0) % 2 === 0 ? before.length : -1;
}

/** Ends code and strong words that were begun, and drops a mark that nothing follows yet. */
function closed(block: string): string {
  const text = block.replace(/(^|[\s(])(\*{1,3}|_{1,2}|~~|`)$/, "$1");
  const code = (text.match(/`/g)?.length ?? 0) % 2 ? "`" : "";
  if (code) return text + code;
  const words = text.replace(/`[^`]*`/g, "");
  const strong = (words.match(/\*\*/g)?.length ?? 0) % 2;
  if (!strong) return text;
  // One of the two stars that end it is there already.
  return /[^*\s]\*$/.test(text) ? `${text}*` : `${text.trimEnd()}**`;
}
