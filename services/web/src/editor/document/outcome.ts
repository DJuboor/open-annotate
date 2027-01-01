/**
 * A document as it would come out: its blocks in the order of reading, with the parts of a
 * paragraph put together. formats/documents.py writes the files, and follows the same rules.
 */
import type { Schemas } from "@/api/client";
import { countOf, isBlank, type Table } from "../table/grid";
import type { Attribute, Label, LabelSchema, ObjectClass } from "../types";
import { orderRelation, stepsOf } from "./order";

export type Role = NonNullable<Schemas["Workspace"]["block_roles"]>[string];

export interface Block {
  label: Label;
  role: Role;
  /** Of a heading. 1 is the title of the document. */
  level: number;
  /** Where its text is. Undefined when its class has no field for that. */
  field: Attribute | undefined;
  text: string;
  page: number;
  /** What it goes on with on later pages. */
  joined: Block[];
}

export interface Outcome {
  ordered: Block[];
  /** Without a place in the order of reading. They come out at the end. */
  loose: Block[];
  /** What repeats on every page and is left out. */
  aside: Block[];
}

/** @param labels Of the document, from the top of the first page to the end of the last. */
export function outcomeOf(
  labels: readonly Label[],
  links: readonly Label[],
  schema: LabelSchema,
  roles: Readonly<Record<string, Role>>,
  fieldOf: (owner: ObjectClass, label: Label) => Attribute | undefined,
): Outcome {
  const classes = new Map(schema.classes?.map((c) => [c.id, c]));
  const blocks = new Map<string, Block>();
  for (const label of labels) {
    const owner = classes.get(label.class_id);
    const role = roles[label.class_id];
    if (!owner || !role) continue;
    const field = fieldOf(owner, label);
    const level = owner.attributes?.find((a) => a.id === "level")?.options;
    const chosen = level?.findIndex((o) => o.id === label.attributes.level) ?? -1;
    blocks.set(label.id, {
      label,
      role,
      level: role === "title" ? 1 : 2 + Math.max(0, chosen),
      field,
      text: field ? String(label.attributes[field.id] ?? "") : "",
      page: (label.data as { page?: number | null }).page ?? 0,
      joined: [],
    });
  }
  const before = new Map<string, string>(); // what a part goes on from
  for (const { source, target } of ends(links, schema, "same")) {
    let top: string | undefined = source;
    while (top && top !== target) top = before.get(top);
    const [first, part] = [blocks.get(source), blocks.get(target)];
    if (!first || !part || before.has(target) || top) continue;
    before.set(target, source);
    first.joined.push(part);
  }
  const type = orderRelation(schema)?.id;
  const steps = orderOf(links.filter((l) => l.kind === "relation" && l.class_id === type) as never);
  const first = [...blocks].filter(([id]) => !before.has(id)).map(([, block]) => block);
  const main = first.filter((b) => b.role !== "aside");
  const stepOf = (b: Block) => steps.get(b.label.id);
  // Several chains come one after the other, those that begin earlier first.
  const chains = new Map<number, number>();
  for (const block of blocks.values()) {
    const step = stepOf(block);
    if (step?.at === 1) chains.set(step.chain, chains.size);
  }
  const rank = (b: Block) => {
    const { chain, at } = stepOf(b)!;
    return [chains.get(chain) ?? chains.size + chain, at] as const;
  };
  return {
    ordered: main.filter(stepOf).sort((a, b) => rank(a)[0] - rank(b)[0] || rank(a)[1] - rank(b)[1]),
    loose: main.filter((b) => !stepOf(b)),
    aside: first.filter((b) => b.role === "aside"),
  };
}

/** Which chain of the order each label is in, and where. */
function orderOf(links: Parameters<typeof stepsOf>[0]) {
  const found = new Map<string, { chain: number; at: number }>();
  let chain = -1;
  for (const [id, at] of stepsOf(links)) {
    if (at === 1) chain += 1;
    found.set(id, { chain, at });
  }
  return found;
}

function ends(links: readonly Label[], schema: LabelSchema, means: string) {
  const types = new Set(schema.relations?.filter((r) => r.means === means).map((r) => r.id));
  return links.flatMap((l) => (l.kind === "relation" && types.has(l.class_id) ? [l.data] : []));
}

/** A block, and what it goes on with. */
export const partsOf = (block: Block): Block[] => [block, ...block.joined.flatMap(partsOf)];

// --- Text ------------------------------------------------------------------------------------

const WITHOUT_SPACES = /[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]/; // Chinese, Japanese

/** The lines of a paragraph as one. A word that was divided is whole again. */
export function flow(text: string): string {
  let found = "";
  for (const line of text.split(/\r?\n/).map((l) => l.trim())) {
    if (!line) continue;
    if (!found) found = line;
    else if (/[\p{L}\p{N}_][-\u00ad]$/u.test(found))
      found = (/^\p{Ll}/u.test(line) ? found.slice(0, -1) : found.replace(/\u00ad+$/, "")) + line;
    else if (WITHOUT_SPACES.test(found.at(-1)!) || WITHOUT_SPACES.test(line[0]!)) found += line;
    else found += ` ${line}`;
  }
  return found;
}

export const whole = (block: Block): string =>
  flow(
    partsOf(block)
      .map((part) => part.text)
      .join("\n"),
  );

// The same as ITEM in reading.py.
const ITEM = /^\s*([•◦▪‣●○■*\u2013-]|\(?\d{1,2}[.)]|\(?(?:[a-zA-Z]|[ivx]{1,4})\))\s+(?=\S)/;

/** The items of a list in one block: a number or nothing, and the text. */
export function itemsIn(block: Block): { number: number | null; text: string }[] {
  const items: string[][] = [];
  for (const line of partsOf(block).flatMap((part) => part.text.split("\n"))) {
    if (ITEM.test(line) || !items.length) items.push([]);
    items.at(-1)!.push(line);
  }
  return items.map((lines) => {
    const text = flow(lines.join("\n"));
    const mark = ITEM.exec(text);
    const number = /^\(?(\d+)[.)]/.exec(text);
    // Marks such as (a) say something that a bullet does not, so they stay.
    const isBullet = mark && !/^\(?[a-zA-Z]+\)$/.test(mark[1]!);
    return {
      number: number ? Number(number[1]) : null,
      text: isBullet ? text.slice(mark[0].length) : text,
    };
  });
}

/** The parts of a text, and whether each is a formula. */
export function runsIn(text: string): { text: string; isFormula: boolean }[] {
  // A dollar before a space or after one is money, as is one with a number behind it.
  return text
    .split(/(\$(?!\s)[^$\n]+?(?<!\s)\$(?!\d))/)
    .map((part, n) => ({ text: n % 2 ? part.slice(1, -1) : part, isFormula: n % 2 === 1 }))
    .filter((run) => run.text);
}

export const latexOf = (text: string): string =>
  text
    .trim()
    .replace(/^\$+|\$+$/g, "")
    .trim();

// --- Tables ----------------------------------------------------------------------------------

export interface Cell {
  text: string;
  wide: number;
  high: number;
  isHeader: boolean;
  /** Where it is in a table label, which is corrected in the editor for tables. */
  at?: { readonly row: number; readonly column: number };
}

/** The rows of a table, or null when nobody has divided or read it yet. */
export const rowsIn = ({ label, text }: Block): Cell[][] | null =>
  label.kind === "table" ? rowsOf(label.data) : tableIn(text);

function rowsOf(table: Table): Cell[][] | null {
  if (isBlank(table)) return null;
  const rows = Array.from({ length: countOf(table, "row") }, (): Cell[] => []);
  for (const { row, column, text, header, row_span, column_span } of table.cells)
    rows[row]?.push({
      text: text ?? "",
      wide: column_span ?? 1,
      high: row_span ?? 1,
      isHeader: !!header,
      at: { row, column },
    });
  return rows;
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
