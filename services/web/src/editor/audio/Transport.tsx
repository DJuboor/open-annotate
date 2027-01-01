/** The buttons between the waveform and the transcript, and those in the top bar. */
import {
  ArrowDownFromLine,
  ArrowLeftToLine,
  ArrowRightToLine,
  ArrowUpFromLine,
  AudioLines,
  AudioWaveform,
  Captions,
  CirclePlay,
  Ear,
  Languages,
  Magnet,
  Maximize,
  Merge,
  Minus,
  Pause,
  Play,
  Plus,
  Repeat,
  RotateCcw,
  SlidersHorizontal,
  Split,
  TextCursorInput,
} from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import { cn } from "@/lib/cn";
import { clock, plural } from "@/lib/format";
import { Checkbox, IconButton, Popover, Select, Swatch, TextButton, Tooltip } from "@/ui";
import { useEditor } from "../context";
import { Divider } from "../Frame";
import { LookFields } from "./LookFields";
import { PartHint } from "./PartHint";
import { useTape, useTapeState } from "./useTape";

export function Transport() {
  const tape = useTape();
  const readOnly = useEditor((s) => s.readOnly);
  const loop = useTapeState((s) => s.loop);
  const rate = useTapeState((s) => s.rate);
  const recording = useTapeState((s) => s.draft !== null);
  const one = useEditor((s) => s.selected.size === 1);
  const some = useEditor((s) => s.selected.size > 0);
  const bandOnly = useTapeState((s) => s.bandOnly);
  return (
    <div className="flex h-14 shrink-0 items-center gap-1 overflow-hidden px-3">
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
      {tape.hasBoxes && (
        <IconButton
          icon={Ear}
          label="Hear only the frequencies of the selected box"
          keys="i"
          pressed={bandOnly}
          onClick={() => tape.toggleBandOnly()}
        />
      )}
      <Select
        aria-label="Speed"
        size="sm"
        className="num w-21 shrink-0"
        value={String(rate)}
        onChange={(value) => tape.setRate(Number(value))}
        options={tape.rates.map((r) => ({ value: String(r), label: `${r}×` }))}
      />
      {!readOnly && tape.parts && (
        <>
          <Divider vertical />
          <PartHint parts={tape.parts} />
        </>
      )}
      {!readOnly && tape.isMarked && !tape.parts && (
        <>
          <Divider vertical />
          <IconButton
            icon={ArrowLeftToLine}
            label={recording ? "End it here and start the next" : "Start a segment here"}
            keys="a"
            pressed={recording}
            onClick={() => tape.begin()}
          />
          <IconButton
            icon={ArrowRightToLine}
            label="End it here"
            keys="d"
            disabled={!recording && !one}
            onClick={() => tape.end()}
          />
          <IconButton icon={Split} label="Split here" keys="s" onClick={() => tape.split()} />
          <IconButton
            icon={Merge}
            label="Join with the next of its class"
            keys="j"
            disabled={!some}
            onClick={() => tape.join()}
          />
          {!tape.onlyBoxes && (
            <IconButton
              icon={AudioLines}
              label="Label the sound here"
              keys="h"
              onClick={() => tape.labelHere()}
            />
          )}
          {tape.layers.areUsed && <LayerButtons some={some} />}
        </>
      )}
      {tape.isMarked && <Unlabeled />}
    </div>
  );
}

/** For classes that lie in each other: from a sentence to its words and to their sounds. */
function LayerButtons({ some }: { some: boolean }) {
  const tape = useTape();
  const signs = useTapeState((s) => s.signs > 0);
  return (
    <>
      <Divider vertical />
      <IconButton
        icon={CirclePlay}
        label="Play this one"
        keys="k"
        disabled={!some}
        onClick={() => tape.playSelected()}
      />
      <IconButton
        icon={ArrowUpFromLine}
        label="One layer up"
        keys="shift+arrowup"
        disabled={!some}
        onClick={() => tape.goToLayer(-1)}
      />
      <IconButton
        icon={ArrowDownFromLine}
        label="One layer down"
        keys="shift+arrowdown"
        disabled={!some}
        onClick={() => tape.goToLayer(1)}
      />
      <IconButton
        icon={TextCursorInput}
        label="Make its words, or its sounds, from the text"
        keys="r"
        disabled={!some}
        onClick={() => tape.makeLower()}
      />
      <IconButton
        icon={Languages}
        label="Signs of the IPA"
        keys="q"
        pressed={signs}
        onClick={() => tape.set({ signs: signs ? 0 : 1 })}
      />
    </>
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

/** On a phone, one line between the sound and the words: where it is, and what is left. */
export function Now() {
  return (
    <div className="flex h-10 shrink-0 items-center px-2">
      <Position />
      <Unlabeled />
    </div>
  );
}

/** The time at the playhead. It is written directly, so nothing else draws again with it. */
function Position() {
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
      <span ref={text} data-position className="inline-block min-w-14 text-right text-ink">
        0:00.00
      </span>{" "}
      / {clock(tape.duration, 0)}
    </span>
  );
}

function Unlabeled() {
  const tape = useTape();
  const labels = useEditor((s) => s.labels);
  const peaks = useTapeState((s) => s.peaks);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the tape reads labels and peaks itself
  const count = useMemo(
    () => (peaks === "loading" ? 0 : tape.unlabeled.length),
    [tape, labels, peaks],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: the tape reads labels itself
  const mayOverlap = useMemo(() => peaks !== "loading" && tape.mayOverlap, [tape, labels, peaks]);
  if (!count && !mayOverlap) return null;
  // Where two people speak at once, one label covers both, and only ears find the second one.
  if (!count)
    return (
      <Tooltip content="Play it once more from the beginning, for a “mm-hm” over somebody else">
        <TextButton
          className="mr-1 ml-auto min-w-0 truncate pointer-coarse:py-2.5"
          onClick={() => tape.listenAgain()}
        >
          Listen for people who speak over others
        </TextButton>
      </Tooltip>
    );
  return (
    <Tooltip content="Go to the next one" keys="g">
      <TextButton
        className="mr-1 ml-auto min-w-0 truncate pointer-coarse:py-2.5"
        data-unlabeled={count}
        onClick={() => tape.goToUnlabeled()}
      >
        {plural(count, peaks && !tape.parts ? "sound" : "part")} without a label
      </TextButton>
    </Tooltip>
  );
}

/** Zoom and what is shown, for the top bar. */
export function ViewBar() {
  const tape = useTape();
  const readOnly = useEditor((s) => s.readOnly);
  const spectrum = useTapeState((s) => s.spectrum);
  const snap = useTapeState((s) => s.snap);
  return (
    <>
      <IconButton icon={Minus} label="Zoom out" keys="-" onClick={() => tape.zoom(1 / 1.5)} />
      <IconButton icon={Plus} label="Zoom in" keys="+" onClick={() => tape.zoom(1.5)} />
      <IconButton
        icon={Maximize}
        label="Show the whole recording"
        keys="f"
        onClick={() => tape.showAll()}
      />
      <Divider vertical />
      <IconButton
        icon={AudioWaveform}
        label="Spectrogram"
        keys="t"
        pressed={spectrum}
        onClick={() => tape.toggleSpectrum()}
      />
      {spectrum && (
        <Popover
          align="center"
          className="w-72"
          trigger={<IconButton icon={SlidersHorizontal} label="How the spectrogram looks" />}
        >
          <LookFields />
        </Popover>
      )}
      {!readOnly && tape.isMarked && !tape.parts && !tape.onlyBoxes && (
        <>
          <IconButton
            icon={Magnet}
            label="Snap to sounds and other edges"
            keys="m"
            pressed={snap}
            onClick={() => tape.set({ snap: !snap })}
          />
          <Popover
            align="center"
            className="w-64 space-y-2"
            trigger={<IconButton icon={Captions} label="Transcripts" />}
          >
            <Written />
          </Popover>
        </>
      )}
    </>
  );
}

/** Which classes get a text. */
export function Written() {
  const tape = useTape();
  const written = useTapeState((s) => s.written);
  return (
    <>
      <p className="text-caption text-ink-3">
        Write down what is said in segments of these classes:
      </p>
      <div className="max-h-72 space-y-2 overflow-y-auto">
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
    </>
  );
}
