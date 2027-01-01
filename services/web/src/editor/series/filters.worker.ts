/** Filters the pieces of a recording beside the page, so that it never waits for them. */
import { compute, type Task } from "./filters";

self.onmessage = ({ data }: MessageEvent<Task>) => {
  const done = compute(data);
  self.postMessage(done, {
    transfer: [done.values.buffer, ...done.pairs.map((p) => p.buffer)],
  });
};
