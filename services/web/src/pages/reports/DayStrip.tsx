/** The days of one person or project as a strip: the stronger the color, the more work. */
import { type PointerEvent, useEffect, useRef, useState } from "react";
import { LOCALE } from "@/lib/format";
import { workTime } from "@/pages/projects/quality/words";

const named = new Intl.DateTimeFormat(LOCALE, {
  weekday: "short",
  month: "short",
  day: "numeric",
});
const MOST_CELLS = 62;

export function DayStrip({
  values,
  days,
  most,
}: {
  /** Milliseconds of work for each day. */
  values: number[];
  days: string[];
  /** The most that anybody worked in a day: the strongest color. */
  most: number;
}) {
  const [active, setActive] = useState<{ cell: number; left: number; top: number } | null>(null);
  const strip = useRef<HTMLSpanElement>(null);
  const isRead = active !== null;
  // The day that a finger pointed at stays until it touches something else.
  useEffect(() => {
    if (!isRead) return;
    const leave = (event: Event) =>
      !strip.current?.contains(event.target as Node) && setActive(null);
    document.addEventListener("pointerdown", leave);
    return () => document.removeEventListener("pointerdown", leave);
  }, [isRead]);
  // Of a long period, a cell stands for a week or more, by its average day.
  const size = values.length > MOST_CELLS ? Math.ceil(values.length / MOST_CELLS / 7) * 7 : 1;
  const cells = Array.from({ length: Math.ceil(values.length / size) }, (_, i) => {
    const part = values.slice(i * size, (i + 1) * size);
    return { sum: part.reduce((a, b) => a + b, 0), days: part.length };
  });
  const point = (event: PointerEvent<HTMLElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const row = event.currentTarget.closest("[role=row]")!.getBoundingClientRect();
    const at = Math.floor(((event.clientX - box.left) / box.width) * cells.length);
    setActive({
      cell: Math.min(Math.max(at, 0), cells.length - 1),
      left: Math.min(event.clientX - row.left, row.width - 150),
      top: box.top - row.top - 6,
    });
  };
  const first = active === null ? undefined : days[active.cell * size];
  const shown = active === null ? undefined : cells[active.cell];
  const day = first && named.format(new Date(`${first}T12:00:00`));
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: the link of the row does the same with the keyboard
    <span
      ref={strip}
      // Above the link that covers the row, so a click has to be passed on. A finger reads a day.
      className="z-1 block w-full max-sm:w-[calc(100vw-2rem)]"
      onPointerMove={point}
      onPointerDown={point}
      onPointerLeave={(e) => e.pointerType === "mouse" && setActive(null)}
      onClick={(e) => {
        const isMouse = (e.nativeEvent as globalThis.PointerEvent).pointerType === "mouse";
        const row = e.currentTarget.closest("[role=row]");
        if (isMouse) row?.querySelector<HTMLElement>("a, button")?.click();
      }}
    >
      <span aria-hidden className="flex h-5 w-full gap-px">
        {cells.map((c, i) => (
          <span
            key={i}
            className="min-w-0 flex-1 rounded-[2px]"
            style={{
              background: c.sum
                ? `color-mix(in oklab, var(--accent) ${Math.round(15 + (85 * c.sum) / c.days / (most || 1))}%, var(--canvas))`
                : "var(--hover)",
              outline: i === active?.cell ? "1.5px solid var(--ink)" : undefined,
            }}
          />
        ))}
      </span>
      {active && shown && (
        <span
          className="num -translate-y-full pointer-events-none absolute z-2 whitespace-nowrap rounded-xs bg-raised px-2 py-1 text-caption shadow-pop"
          style={{ left: active.left, top: active.top }}
        >
          {size > 1 ? `${shown.days} days from ${day}` : day}:{" "}
          {shown.sum ? workTime(shown.sum) : "nothing"}
        </span>
      )}
    </span>
  );
}
