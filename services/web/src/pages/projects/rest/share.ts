/**
 * The slider goes by the square root of the number, so that among thousands of places somebody can
 * still choose the first ten.
 */
export const shareOf = (taken: number, all: number): number =>
  Math.round(1000 * Math.sqrt(taken / all));
export const countAt = (value: number, all: number): number =>
  Math.round((value / 1000) ** 2 * all);
