/** Searches for similar places away from the page, so that it goes on moving meanwhile. */
import { findAlike, type Matches, type Search } from "./alike";

export type Answer = { progress: number } | { matches: Matches } | { error: string };

const say = (answer: Answer, transfer: Transferable[] = []) =>
  (self as unknown as Worker).postMessage(answer, transfer);

self.onmessage = ({ data }: MessageEvent<Search>) => {
  try {
    const matches = findAlike(data, (progress) => say({ progress }));
    say({ matches }, [matches.at.buffer, matches.scores.buffer]);
  } catch (error) {
    say({ error: error instanceof Error ? error.message : String(error) });
  }
};
