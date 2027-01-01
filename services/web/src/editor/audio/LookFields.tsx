/** What people choose about the spectrogram, and the edge that makes it higher. */
import { type PointerEvent, useRef } from "react";
import { Field, Segmented, Select, Slider } from "@/ui";
import { LEAST_RANGE, MOST_RANGE, type PresetId, presetOf, presetsOf, WINDOWS } from "./look";
import { Typed } from "./Typed";
import { useTape, useTapeState } from "./useTape";

const OWN = "own";
const [SHORTEST, LONGEST] = [80, 1200]; // pixels

export function LookFields() {
  const tape = useTape();
  const look = useTapeState((s) => s.look);
  const ranges = useTapeState((s) => s.ranges);
  const preset = presetOf(look);
  const choices = [
    ...presetsOf.map(([value, { name }]) => ({ value: value as string, label: name })),
    ...(preset ? [] : [{ value: OWN, label: "Your own" }]),
  ];
  return (
    <div className="space-y-4">
      <Field label="Suits">
        <Select
          size="sm"
          value={preset ?? OWN}
          options={choices}
          onChange={(id) => id !== OWN && tape.choosePreset(id as PresetId)}
        />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Typed
          label="Lowest, Hz"
          value={look.low}
          onChange={(low) =>
            tape.setLook({ low: Math.min(low ?? 0, (look.high ?? Number.POSITIVE_INFINITY) - 1) })
          }
        />
        <Typed
          label="Highest, Hz"
          value={look.high}
          placeholder="All there is"
          onChange={(high) =>
            tape.setLook({ high: high === null ? null : Math.max(high, look.low + 1) })
          }
        />
      </div>
      <Field label="Frequencies">
        <Segmented
          aria-label="How frequencies are spread"
          className="flex"
          value={look.scale}
          onChange={(scale) => tape.setLook({ scale })}
          options={[
            { value: "linear", label: "Even", title: "Every kHz is as high as the others" },
            { value: "mel", label: "As heard", title: "Mel: low tones get more room" },
            { value: "log", label: "Octaves", title: "Logarithmic: every octave is as high" },
          ]}
        />
      </Field>
      <Field
        label="Window"
        hint="Short windows show when a sound begins, long ones which tones it has."
      >
        <Select
          size="sm"
          value={String(look.window)}
          options={[...new Set([...WINDOWS, look.window])]
            .sort((a, b) => a - b)
            .map((ms) => ({ value: String(ms), label: `${ms} ms` }))}
          onChange={(ms) => tape.setLook({ window: Number(ms) })}
        />
      </Field>
      <div className="space-y-2">
        <p className="font-[560] text-small">Contrast</p>
        <Slider
          aria-label="Contrast"
          min={LEAST_RANGE}
          max={MOST_RANGE}
          step={2}
          value={LEAST_RANGE + MOST_RANGE - look.range}
          onChange={(value) => tape.setLook({ range: LEAST_RANGE + MOST_RANGE - value })}
        />
      </div>
      {!tape.onlyBoxes && (
        <>
          <div className="grid grid-cols-2 gap-3">
            <Typed
              label="Pitch from, Hz"
              value={ranges.floor}
              onChange={(floor) => tape.setRanges({ floor: Math.max(20, floor ?? 0) })}
            />
            <Typed
              label="Pitch to, Hz"
              value={ranges.ceiling}
              onChange={(ceiling) => tape.setRanges({ ceiling: ceiling ?? 0 })}
            />
          </div>
          <Field label="Five formants below">
            <Segmented
              aria-label="Five formants below"
              className="flex"
              value={String(ranges.formants)}
              onChange={(hz) => tape.setRanges({ formants: Number(hz) })}
              options={[
                { value: "5000", label: "5,000 Hz", title: "Suits low voices" },
                { value: "5500", label: "5,500 Hz", title: "Suits high voices" },
                { value: "8000", label: "8,000 Hz", title: "Suits children" },
              ]}
            />
          </Field>
        </>
      )}
    </div>
  );
}

/** The lower edge of the spectrogram, which makes it as high as somebody needs it. */
export function TallHandle() {
  const tape = useTape();
  const shown = useTapeState((s) => s.spectrum && s.samples !== "failed");
  const tallNow = useTapeState((s) => s.tallNow);
  const held = useRef<{ y: number; tall: number } | null>(null);
  if (!shown) return null;
  const set = (tall: number) => tape.setTall(Math.max(SHORTEST, Math.min(LONGEST, tall)));
  return (
    <div className="relative z-10 h-0 shrink-0">
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Height of the spectrogram"
        aria-valuenow={Math.round(tallNow)}
        aria-valuemin={SHORTEST}
        aria-valuemax={LONGEST}
        tabIndex={0}
        className="group/edge absolute inset-x-0 -top-1.5 flex h-3 cursor-row-resize touch-none items-center justify-center outline-none pointer-coarse:-top-3 pointer-coarse:h-6"
        onPointerDown={(e: PointerEvent<HTMLDivElement>) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          held.current = { y: e.clientY, tall: tallNow };
        }}
        onPointerMove={(e) => {
          if (held.current) set(held.current.tall + e.clientY - held.current.y);
        }}
        onLostPointerCapture={() => {
          held.current = null;
        }}
        onKeyDown={(e) => {
          const by = { ArrowDown: 20, ArrowUp: -20 }[e.key];
          if (!by) return;
          e.preventDefault();
          e.stopPropagation();
          set(tallNow + by);
        }}
      >
        <span className="h-1 w-9 rounded-full bg-line-2 transition-colors group-hover/edge:bg-ink-4 group-focus-visible/edge:bg-accent" />
      </div>
    </div>
  );
}
