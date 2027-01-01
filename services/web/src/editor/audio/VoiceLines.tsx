/**
 * Pitch, formants and loudness: a button for each beside the times, which says the value at the
 * playhead once its line is shown.
 */
import { useEffect, useRef } from "react";
import { cn } from "@/lib/cn";
import { Tooltip } from "@/ui";
import { useSmall } from "../Frame";
import { LINES, type Line, MOST_IN_SIGHT, type Reading } from "./curves";
import { useTape, useTapeState } from "./useTape";

const whole = (value: number) => Math.round(value).toLocaleString();
export const LINE: Record<
  Line,
  { name: string; keys: string; color: string; says: (reading: Reading) => string }
> = {
  pitch: {
    name: "Pitch",
    keys: "shift+p",
    color: "var(--trace-2)",
    says: ({ pitch }) => (pitch === null ? "no voice" : `${whole(pitch)} Hz`),
  },
  formants: {
    name: "Formants",
    keys: "shift+m",
    color: "var(--trace-3)",
    says: ({ formants }) => {
      const found = formants.slice(0, 3).filter((hz) => hz !== null);
      return found.length ? `${found.map(whole).join(" · ")} Hz` : "none";
    },
  },
  loudness: {
    name: "Loudness",
    keys: "shift+l",
    color: "var(--trace-4)",
    says: ({ loudness }) => (loudness === null ? "" : `${whole(loudness)} dB`),
  },
};

export function VoiceLines() {
  const tape = useTape();
  const small = useSmall();
  const lines = useTapeState((s) => s.lines);
  const shown = useTapeState((s) => s.spectrum && s.samples !== "failed");
  const values = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!shown || !lines.size) return;
    return tape.onFrame((now) => {
      const { from, scale } = tape.view;
      const isFar = tape.width / scale > MOST_IN_SIGHT;
      const reading = tape.curves?.at(now);
      for (const line of lines) {
        const field = values.current?.querySelector(`[data-line="${line}"]`);
        const isInSight = now >= from && now <= from + tape.width / scale;
        const said = isFar ? "zoom in" : reading && isInSight ? LINE[line].says(reading) : "";
        if (field && field.textContent !== said) field.textContent = said;
      }
    });
  }, [tape, shown, lines]);
  if (!shown || (tape.onlyBoxes && !lines.size)) return null;
  return (
    <div
      ref={values}
      className="pointer-events-none absolute top-0 right-1 z-10 flex bg-surface pointer-coarse:h-5"
    >
      {LINES.map((line) => {
        const { name, keys, color } = LINE[line];
        const isOn = lines.has(line);
        return (
          <Tooltip key={line} content={isOn ? `Hide the ${name.toLowerCase()}` : name} keys={keys}>
            <button
              type="button"
              aria-pressed={isOn}
              onClick={() => tape.toggleLine(line)}
              className="pointer-events-auto flex items-center pointer-coarse:items-start pointer-coarse:min-h-11 pointer-coarse:px-0.5"
            >
              <span
                className={cn(
                  "flex h-5 items-center gap-1.5 whitespace-nowrap rounded-full bg-surface px-2 text-caption transition-colors",
                  isOn ? "font-[560] text-ink" : "text-ink-3 hover:text-ink",
                )}
              >
                <span
                  aria-hidden
                  className="size-2 rounded-full border-[1.5px]"
                  style={{ borderColor: color, background: isOn ? color : "transparent" }}
                />
                {!(small && isOn) && name}
                <span data-line={line} className={cn("num", !isOn && "hidden")} />
              </span>
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
}
