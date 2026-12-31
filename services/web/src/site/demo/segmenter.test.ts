import { expect, it, vi } from "vitest";
import type { Subject } from "@/editor/canvas/tools/smart/segmenter";
import type { ModelFiles } from "@/editor/canvas/tools/smart/worker";
import { DemoSegmenter } from "./segmenter";

vi.mock("@/editor/canvas/tools/smart/segmenter", async () => {
  const { createStore } = await import("zustand/vanilla");
  /** A model that is ready at once, and finds only the cabin of a boat. */
  class BrowserSegmenter {
    store = createStore(() => ({ phase: "ready", quick: true }));
    start = () => this.store.setState({});
    prepare = async () => {};
    find = async () => "the model";
  }
  return { BrowserSegmenter };
});

/** A photo of 100 x 100 with a boat, which was outlined before. */
const photo = { key: "boats.jpg", width: 100, height: 100 } as Subject;
const boat: [number, number][] = [
  [10, 10],
  [50, 10],
  [50, 40],
  [10, 40],
];

it("gives the whole boat for a click on it, and asks the model about everything else", async () => {
  const path = {
    isPointInPath: ({ corners }: Path2D & { corners: typeof boat }, x: number, y: number) =>
      x > corners[0]![0] && x < corners[1]![0] && y > corners[1]![1] && y < corners[2]![1],
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(path as never);
  vi.stubGlobal(
    "Path2D",
    class {
      corners: number[][] = [];
      moveTo(x: number, y: number) {
        this.corners.push([x, y]);
      }
      lineTo(x: number, y: number) {
        this.corners.push([x, y]);
      }
      closePath() {}
    },
  );
  const segmenter = new DemoSegmenter(
    async () => ({}) as ModelFiles,
    new Map([[photo.key, [{ rings: [boat] }]]]),
  );
  segmenter.start();
  await vi.waitFor(() => expect(segmenter.model.getState().phase).toBe("ready"));
  await segmenter.prepare(photo); // the model has seen the photo as well
  const click = (x: number, y: number) => ({ kind: "polygon", points: [[x, y, true]] }) as never;

  const found = await segmenter.find(photo, click(20, 20));
  expect(found).toMatchObject({ kind: "polygon", data: { rings: [boat] } });
  expect(await segmenter.find(photo, click(80, 80))).toBe("the model");
});
