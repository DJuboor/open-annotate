/** The two ends of the row below the recording: playing it, and how it looks. */
import { Pause, Play, Repeat, RotateCcw } from "lucide-react";
import { useEffect, useRef } from "react";
import { cn } from "@/lib/cn";
import { clock } from "@/lib/format";
import { Button, Checkbox, IconButton, Kbd, Menu, Swatch, Tooltip } from "@/ui";
import { useEditor } from "../context";
import { Corner } from "../WorkBar";
import { LookFields } from "./LookFields";
import { useTape, useTapeState } from "./useTape";

export function Transport() {
  const tape = useTape();
  const loop = useTapeState((s) => s.loop);
  return (
    <>
      <PlayButton size="size-10" />
      <IconButton
        icon={RotateCcw}
        label="Back two seconds"
        keys="shift+tab"
        onClick={() => tape.skip(-2000)}
      />
      <Position />
      {tape.isMarked && !tape.parts && (
        <IconButton
          icon={Repeat}
          label="Repeat the selected segment"
          keys="l"
          pressed={loop}
          onClick={() => tape.toggleLoop()}
        />
      )}
      <Speed />
    </>
  );
}

export function Speed() {
  const tape = useTape();
  const rate = useTapeState((s) => s.rate);
  return (
    <Menu
      align="start"
      side="top"
      trigger={
        <Button
          variant="ghost"
          size="sm"
          aria-label={`Speed ${rate}×`}
          className="num w-12 px-0 font-normal"
        >
          {rate}×
        </Button>
      }
      items={tape.rates.map((r) => ({
        label: `${r}×`,
        checked: r === rate,
        onSelect: () => tape.setRate(r),
      }))}
    />
  );
}

/** The largest button there is, so nobody looks for it. */
export function PlayButton({ size }: { size: string }) {
  const tape = useTape();
  const playing = useTapeState((s) => s.playing);
  const Icon = playing ? Pause : Play;
  return (
    <Tooltip content={playing ? "Pause" : "Play"} keys="tab">
      <button
        type="button"
        aria-label={playing ? "Pause" : "Play"}
        onClick={() => tape.toggle()}
        className={cn(
          "grid shrink-0 place-items-center rounded-full bg-raised text-ink shadow-card transition-transform active:scale-95 dark:bg-line-2 [&_svg]:fill-current",
          size,
        )}
      >
        <Icon className={cn("size-[42%]", !playing && "translate-x-[6%]")} aria-hidden />
      </button>
    </Tooltip>
  );
}

/** The time at the playhead. It is written directly, so nothing else draws again with it. */
export function Position() {
  const tape = useTape();
  const text = useRef<HTMLSpanElement>(null);
  useTapeState((s) => s.sound); // the length may be known only now
  useEffect(
    () =>
      tape.onFrame((now) => {
        const said = clock(now + 0.5, 2);
        if (text.current && text.current.textContent !== said) text.current.textContent = said;
      }),
    [tape],
  );
  return (
    <span translate="no" className="num whitespace-nowrap px-2 text-ink-3">
      <span ref={text} data-position className="inline-block min-w-12 text-ink">
        0:00.00
      </span>{" "}
      / {clock(tape.duration, 0)}
    </span>
  );
}

/** Zoom, the spectrogram, and what else is shown or snapped to. */
export function Looking() {
  const tape = useTape();
  const readOnly = useEditor((s) => s.readOnly);
  const spectrum = useTapeState((s) => s.spectrum);
  const snap = useTapeState((s) => s.snap);
  return (
    <Corner
      whole="Show the whole recording"
      zoom={{
        all: () => tape.showAll(),
        in: () => tape.zoom(1.5),
        out: () => tape.zoom(1 / 1.5),
      }}
    >
      <Checkbox checked={spectrum} onChange={() => tape.toggleSpectrum()}>
        Spectrogram <Kbd keys="t" className="ml-1 pointer-coarse:hidden" />
      </Checkbox>
      {spectrum && <LookFields />}
      {!readOnly && tape.isMarked && !tape.parts && !tape.onlyBoxes && (
        <>
          <Checkbox checked={snap} onChange={(snap) => tape.set({ snap })}>
            Snap to sounds and edges <Kbd keys="m" className="ml-1 pointer-coarse:hidden" />
          </Checkbox>
          <Written />
        </>
      )}
    </Corner>
  );
}

/** Which classes get a text. */
export function Written() {
  const tape = useTape();
  const written = useTapeState((s) => s.written);
  return (
    <div className="space-y-2">
      <p className="text-caption text-ink-2">Write down what is said in</p>
      {tape.classes.map((c) => (
        <Checkbox
          key={c.id}
          checked={written.has(c.id)}
          onChange={(on) => tape.setWritten(c.id, on)}
        >
          <span className="inline-flex items-center gap-2">
            <Swatch color={c.color} />
            {c.name}
          </span>
        </Checkbox>
      ))}
    </div>
  );
}
