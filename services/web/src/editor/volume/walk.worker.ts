/// <reference lib="webworker" />
import type { Slice } from "./copy";
import { type Columns, mixed, Walk } from "./walk";

declare const self: DedicatedWorkerGlobalScope;

export type Order =
  | {
      do: "start";
      walk: number;
      slice: Slice;
      drawn: Columns;
      width: number;
      height: number;
      spacing: number;
    }
  | { do: "next"; walk: number; slice: Slice; goesOn: boolean }
  | { do: "mix"; a: Columns; b: Columns; share: number; width: number; height: number }
  | { do: "end"; walk: number };

const walks = new Map<number, Walk>();

function answer(order: Order): Columns | null {
  if (order.do === "start") {
    const { walk, slice, drawn, width, height, spacing } = order;
    walks.set(walk, new Walk(slice, drawn, width, height, spacing));
    return null;
  }
  if (order.do === "next") return walks.get(order.walk)?.next(order.slice, order.goesOn) ?? null;
  if (order.do === "mix") return mixed(order.a, order.b, order.share, order.width, order.height);
  walks.delete(order.walk);
  return null;
}

self.onmessage = ({ data: { id, order } }: MessageEvent<{ id: number; order: Order }>) => {
  try {
    self.postMessage({ id, columns: answer(order) });
  } catch {
    self.postMessage({ id, columns: null });
  }
};
