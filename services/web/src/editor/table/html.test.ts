import { expect, it } from "vitest";
import { inList, tableIn, withCell } from "./html";

it("changes one cell of a table and nothing else", () => {
  const rows = tableIn('<table><tr><th colspan="2">Birds</th></tr><tr><td>1</td><td>2</td></tr>');
  expect(withCell(rows!, [1, 1], "< 3")).toBe(
    '<table><tr><th colspan="2">Birds</th></tr><tr><td>1</td><td>&lt; 3</td></tr></table>',
  );
});

it("says in a list what the cells of a table say, and not its HTML", () => {
  const table = "<table><tr><th>Birds</th><td></td></tr><tr><td>12 &lt; 20</td></tr></table>";
  expect(inList(table)).toBe("Birds 12 < 20");
  expect(inList("a < b")).toBe("a < b");
});
