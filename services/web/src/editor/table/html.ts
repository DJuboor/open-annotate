/** Tables that are written as HTML, as models that read pages write them. */

export interface Cell {
  text: string;
  wide: number;
  high: number;
  isHeader: boolean;
  /** Where it is in a table label, which is corrected in the editor for tables. */
  at?: { readonly row: number; readonly column: number };
}

/** The rows of a table that is written as HTML, or null when it is something else. */
export function tableIn(text: string): Cell[][] | null {
  if (!/<table/i.test(text)) return null;
  // Nothing in such a document runs or loads, and only the texts of its cells are taken.
  const page = new DOMParser().parseFromString(text, "text/html");
  const count = (value: string | null) =>
    Math.min(Math.max(Number.parseInt(value ?? "", 10) || 1, 1), 1000);
  const rows = [...page.querySelectorAll("tr")].map((row) =>
    [...row.querySelectorAll("td, th")].map((cell) => ({
      text: cell.textContent ?? "",
      wide: count(cell.getAttribute("colspan")),
      high: count(cell.getAttribute("rowspan")),
      isHeader: cell.tagName === "TH",
    })),
  );
  const filled = rows.filter((row) => row.length);
  return filled.length ? filled : null;
}

/** The beginning of a text, for a list. Of a table in HTML, what its cells say. */
export function inList(text: string): string {
  const cells = tableIn(text)?.flatMap((row) => row.map((cell) => cell.text.trim()));
  return (cells ? cells.filter(Boolean).join(" ") : text).slice(0, 80);
}

const SIGNS: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };

/** The same table with another text in one cell. */
export function withCell(rows: readonly Cell[][], at: readonly [number, number], text: string) {
  const written = rows.map((row, r) => {
    const cells = row.map((cell, c) => {
      const said = r === at[0] && c === at[1] ? text : cell.text;
      const spans =
        (cell.wide > 1 ? ` colspan="${cell.wide}"` : "") +
        (cell.high > 1 ? ` rowspan="${cell.high}"` : "");
      const name = cell.isHeader ? "th" : "td";
      return `<${name}${spans}>${said.replace(/[&<>]/g, (sign) => SIGNS[sign]!)}</${name}>`;
    });
    return `<tr>${cells.join("")}</tr>`;
  });
  return `<table>${written.join("")}</table>`;
}
