import { afterEach, expect, test, vi } from "vitest";
import { type Mark, OpenScan } from "./openScan";

/** A model that outlines one more slice with each mark, and forgets the scan when told to. */
class Model {
  opened = 0;
  marks: number[] = [];
  isGone = false;
  answer = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname;
    const say = (body: unknown, status = 200) => Response.json(body, { status });
    if (path.endsWith("/scan-sessions")) {
      this.opened++;
      this.isGone = false;
      this.marks = [];
      return say({ id: `session-${this.opened}` }, 201);
    }
    if (this.isGone) return say({ code: "scan_closed", message: "Closed", fields: [] }, 410);
    if (path.endsWith("/undo")) {
      return say({ slices: [{ slice: this.marks.pop(), mask: null }] });
    }
    const { places } = (await request.json()) as Mark;
    this.marks.push(places[0]![2]);
    return say({ slices: [{ slice: places[0]![2], mask: { size: [4, 4], counts: "04" } }] });
  };
}
const on = (slice: number): Mark => ({ kind: "point", places: [[1, 1, slice]], inside: true });

afterEach(() => vi.unstubAllGlobals());

test("a scan that the model forgot is opened again with what was pointed at", async () => {
  const model = new Model();
  vi.stubGlobal("fetch", model.answer);
  const scan = new OpenScan("task", "model");
  await scan.mark(on(3));
  expect([...(await scan.mark(on(4))).keys()]).toEqual([3, 4]);
  model.isGone = true;
  expect([...(await scan.mark(on(5))).keys()]).toEqual([3, 4, 5]);
  expect([model.opened, model.marks]).toEqual([2, [3, 4, 5]]);
  model.isGone = true;
  expect([...(await scan.undo()).keys()]).toEqual([3, 4]);
  expect([model.opened, model.marks]).toEqual([3, [3, 4]]);
  expect([...(await scan.undo()).keys()]).toEqual([3]);
});
