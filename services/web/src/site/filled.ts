import type { CSSProperties } from "react";

/** How much of a slider is filled. */
export const filled = (n: number, min: number, max: number) =>
  ({ "--at": `${((n - min) / (max - min)) * 100}%` }) as CSSProperties;
