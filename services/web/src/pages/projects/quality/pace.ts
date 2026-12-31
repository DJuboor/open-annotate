/** Where the line of finished tasks goes on to, at the pace of the last working days. */

const DAY = 86_400_000;

/** How many days there are from one day to another, such as "2026-12-26". */
export const daysFrom = (from: string, to: string): number =>
  Math.round((Date.parse(to) - Date.parse(from)) / DAY);

export const dayAfter = (day: string, days: number): string =>
  new Date(Date.parse(day) + days * DAY).toISOString().slice(0, 10);

/**
 * The rest of the line, from today, the last of the shown days. An end that is far away would press
 * the past into a corner, so the line then leaves the chart on its way.
 */
export function onward({
  days,
  done,
  total,
  until,
}: {
  /** How many days the chart shows up to today. */
  days: number;
  done: number;
  total: number;
  /** In how many days everything is done. */
  until: number;
}): { last: number; from: number; to: number; arrives: boolean } {
  const room = Math.max(7, Math.round(days * (2 / 3)));
  const arrives = until <= room;
  const shown = arrives ? until : room;
  return {
    last: days - 1 + shown,
    from: done,
    to: arrives ? total : done + ((total - done) * shown) / until,
    arrives,
  };
}
