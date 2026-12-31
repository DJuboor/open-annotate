/**
 * The README compares the same tools with the same facts as the site. When this fails, copy the
 * expected lines into its section "Compared with others".
 */
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { OTHERS, OURS, PARTS, type Tool } from "./tools";

const TOOLS = [OURS, ...OTHERS];
const MARKS = { yes: "●", partly: "◐", extra: "○", no: "–" };
type Part = (typeof PARTS)[number];

const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
const nameOf = (tool: Tool) => (tool === OURS ? `**${tool.name}**` : tool.name);
const priceOf = ({ price: { text, link } }: Tool) =>
  link?.startsWith("http") ? `[${text}](${link})` : text;

/** What the edition with that price has of a part: "6, 1 in part, 3 cost extra". */
function countOf(tool: Tool, { rows }: Part): string {
  const count = (is: keyof typeof MARKS) => rows.filter(({ id }) => tool.has[id]?.is === is).length;
  const [partly, extra] = [count("partly"), count("extra")];
  return [`${count("yes")}`, partly && `${partly} in part`, extra && `${extra} cost extra`]
    .filter(Boolean)
    .join(", ");
}

test("the README has one line for each tool, and one for each feature", () => {
  const parts = PARTS.slice(0, 4);
  const short = [
    line(["Tool", "Ten people for a year", ...parts.map((p) => `${p.title}, of ${p.rows.length}`)]),
    "|---|---|---|---|---|---|",
    ...TOOLS.map((t) => line([nameOf(t), priceOf(t), ...parts.map((p) => countOf(t, p))])),
  ];
  const long = [
    line(["", ...TOOLS.map(nameOf)]),
    `|---|${TOOLS.map(() => ":-:").join("|")}|`,
    ...PARTS.flatMap((part) => [
      line([`**${part.title}**`, ...TOOLS.map(() => "")]),
      ...part.rows.map(({ id, name }) =>
        line([name, ...TOOLS.map(({ has }) => (has[id] ? MARKS[has[id].is] : "?"))]),
      ),
    ]),
  ];
  const [, section = ""] = readFileSync("../../README.md", "utf8").split("Compared with others\n");
  const tables = section
    .split("\n---\n")[0]!
    .split("\n")
    .filter((l) => l.startsWith("|"));
  expect(tables).toEqual([...short, ...long]);
});
