/** Labels in a recording: who speaks when, what they say, and which sounds there are. */
import { useContext, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { clock, plural } from "@/lib/format";
import { markable } from "@/lib/labels";
import { Notice } from "@/ui";
import { useEditor, useSession } from "../context";
import { EditorFrame, useSmall } from "../Frame";
import { Preparing } from "../Preparing";
import { Classes, Compare, Inspector, ItemQuestions, Relations } from "../panels";
import { Suggestions } from "../panels/Suggestions";
import { needsSpeaker } from "../required";
import type { Label } from "../types";
import { Channels } from "./Channels";
import { Keys } from "./Keys";
import { TallHandle } from "./LookFields";
import { mountOverview } from "./overview";
import { Signs } from "./Signs";
import { StretchValues } from "./StretchValues";
import { type Area, type Segment, type SegmentLabel, segmentsIn } from "./segments";
import { ThumbPlayer } from "./ThumbPlayer";
import { Transcript } from "./Transcript";
import { Now, Transport, ViewBar } from "./Transport";
import { Typed } from "./Typed";
import { TapeContext, useNewTape, useTape, useTapeState } from "./useTape";
import { VoiceLines } from "./VoiceLines";
import { Wave } from "./wave";

export default function AudioEditor() {
  const waits = useEditor(
    ({ workspace: { item } }) => item.state === "processing" && !item.peaks_url,
  );
  if (!waits) return <Editor />;
  return (
    <EditorFrame panel={<ItemQuestions />}>
      <Preparing />
    </EditorFrame>
  );
}

function Editor() {
  const tape = useNewTape();
  const small = useSmall();
  const isMarked = !!markable(useEditor((s) => s.workspace.label_schema)).length;
  return (
    <TapeContext value={tape}>
      <EditorFrame
        peek={isMarked ? 66 : undefined}
        thumb={isMarked ? () => tape && <ThumbPlayer /> : undefined}
        bar={tape && <ViewBar />}
        panel={
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            <Suggestions />
            <Compare />
            <ItemQuestions />
            {!small && <Classes />}
            <Inspector
              details={(label) => <Times label={label} />}
              // With a sentence go its words. Labels that are not segments are not on the tape.
              onDelete={tape?.layers.areUsed ? () => tape.remove() : undefined}
            />
            <Relations />
            {small && <Classes />}
          </div>
        }
      >
        {tape && <Work />}
      </EditorFrame>
    </TapeContext>
  );
}

function Work() {
  const tape = useTape();
  const small = useSmall();
  const hasSigns = useTapeState((s) => s.signs > 0);
  const box = useRef<HTMLDivElement>(null);
  const waveHost = useRef<HTMLDivElement>(null);
  const overviewHost = useRef<HTMLDivElement>(null);
  const [wave, setWave] = useState<Wave | null>(null);
  useEffect(() => {
    const wave = new Wave(waveHost.current!, tape, box.current!, small);
    const forget = mountOverview(overviewHost.current!, tape);
    setWave(wave);
    return () => {
      wave.destroy();
      forget();
    };
  }, [tape, small]);
  return (
    <div className="flex h-full flex-col bg-surface">
      <Problems />
      <div
        ref={overviewHost}
        className="relative h-8 shrink-0 cursor-pointer touch-none overflow-hidden bg-sunken max-md:h-9"
      />
      {/* The sound takes the room that the list below leaves free. */}
      <div ref={box} className="shrink-0 grow overflow-y-auto overflow-x-hidden bg-surface">
        <div className="relative">
          <div
            ref={waveHost}
            tabIndex={-1}
            role="application"
            aria-label="Waveform with segments. The transcript below works with the keyboard."
            className="relative touch-none select-none outline-none"
          />
          <Channels />
          <VoiceLines />
        </div>
      </div>
      <TallHandle />
      {small && tape.isMarked ? <Now /> : <Transport />}
      {/* Always as high: with every new row, the wave would move away under the pointer. */}
      {tape.isMarked && (
        <div
          className={cn(
            "flex h-2/5 min-h-54 flex-col max-md:min-h-38",
            hasSigns && "h-[45%] max-md:h-3/5",
          )}
        >
          <Transcript />
          {tape.layers.areUsed && <Signs />}
        </div>
      )}
      <Keys wave={wave} />
    </div>
  );
}

/** What does not work with this recording, and why. */
function Problems() {
  const failed = useTapeState((s) => s.sound === "failed");
  const noPeaks = useTapeState((s) => s.peaks === null);
  const samples = useTapeState((s) => s.samples);
  const tooFar = useTapeState((s) => s.tooFar);
  const spectrum = useTapeState((s) => s.spectrum);
  const processing = useEditor((s) => s.workspace.item.state !== "ready");
  const shape = "rounded-none border-x-0 border-t-0";
  if (processing) return null;
  return (
    <>
      {failed && (
        <Notice tone="bad" className={shape} title="This recording could not be played">
          Check your connection, or whether the file still exists, and open the task again.
        </Notice>
      )}
      {noPeaks && (
        <Notice tone="warn" className={shape} title="The waveform could not be loaded">
          You can still listen and label. Edges do not snap to sounds.
        </Notice>
      )}
      {spectrum && tooFar && (
        <Notice className={shape} title="Zoom in to see the spectrogram">
          More of this recording is in sight than can be measured at once.
        </Notice>
      )}
      {spectrum && samples === "failed" && (
        <Notice tone="warn" className={shape} title="The spectrogram could not be made">
          Check your connection, or whether the file still exists, and open the task again.
        </Notice>
      )}
    </>
  );
}

/** Exact times of a segment. Those of a box and its frequencies can be typed. */
function Times({ label }: { label: Label }) {
  const session = useSession();
  const tape = useContext(TapeContext);
  const small = useSmall();
  if (label.kind !== "segment") return null;
  const { start_ms, end_ms } = label.data;
  if (label.data.low_hz != null) return <BoxFields label={label} />;
  const { duration_ms } = session.state.workspace.item;
  const own = tape?.segments.find((s) => s.id === label.id);
  if (own && !tape!.parts && (tape!.layers.has(label.class_id) || tape!.isMoment(label.class_id)))
    return (
      <>
        <EdgeFields segment={own} />
        <StretchValues segment={own} />
      </>
    );
  const segment =
    !session.state.readOnly && needsSpeaker(label)
      ? tape?.segments.find((s) => s.id === label.id)
      : undefined;
  return (
    <>
      <p className="num text-caption text-ink-3">
        {clock(start_ms + 0.5, 3)} to {clock(end_ms + 0.5, 3)},{" "}
        {((end_ms - start_ms) / 1000).toFixed(3)} s
        {duration_ms != null && end_ms > duration_ms && ". It ends after the recording"}
      </p>
      {tape?.withoutHeight?.id === label.id && (
        <p className="text-caption text-ink-2">
          It has no height yet. Drag over the call on the spectrogram, and this becomes its box.
        </p>
      )}
      {tape && segment && (
        <p className="text-caption text-ink-2">
          {small ? "Tap its name in the list" : "Hold Shift with the digit of a speaker"} to say it
          for {plural(tape.ofSameVoice(segment).length, "segment")} of {tape.nameOf(segment)}.
        </p>
      )}
      {tape && own && !tape.parts && <StretchValues segment={own} />}
    </>
  );
}

/** To the microsecond, without the rest that a division leaves, such as 3.4948449999999999. */
const inSeconds = (ms: number): number => Number((ms / 1000).toFixed(6));

/** When a stretch begins and ends, or when a moment is. Only this one changes. */
function EdgeFields({ segment }: { segment: Segment }) {
  const tape = useTape();
  const readOnly = useEditor((s) => s.readOnly);
  const { start, end } = segment;
  const field = (name: string, value: number, change: (ms: number) => Partial<Area>) => (
    <Typed
      label={name}
      value={inSeconds(value)}
      disabled={readOnly}
      onChange={(typed) =>
        typed !== null &&
        tape.setTimes(segment, { start, end, ...change(typed * 1000) }, undefined, true)
      }
    />
  );
  if (tape.isMoment(segment.label.class_id))
    return field("At, s", start, (ms) => ({ start: ms, end: ms }));
  return (
    <div className="grid grid-cols-3 gap-x-3">
      {field("Starts, s", start, (ms) => ({ start: ms }))}
      {field("Ends, s", end, (ms) => ({ end: ms }))}
      <div className="space-y-1.5">
        <p className="font-[560] text-small">Length</p>
        <p className="num text-small leading-8">{Math.round(end - start).toLocaleString()} ms</p>
      </div>
    </div>
  );
}

function BoxFields({ label }: { label: SegmentLabel }) {
  const tape = useTape();
  const readOnly = useEditor((s) => s.readOnly);
  const [segment] = segmentsIn([label]);
  if (!segment?.band) return null;
  const { start, end, band } = segment;
  const edit = (part: Partial<Area>) => tape.setTimes(segment, { start, end, band, ...part });
  const field = (name: string, value: number, change: (value: number) => Partial<Area>) => (
    <Typed
      label={name}
      value={value}
      disabled={readOnly}
      onChange={(typed) => typed !== null && edit(change(typed))}
    />
  );
  return (
    <div className="grid grid-cols-2 gap-x-3 gap-y-2.5">
      {field("Starts, s", inSeconds(start), (s) => ({ start: s * 1000 }))}
      {field("Ends, s", inSeconds(end), (s) => ({ end: s * 1000 }))}
      {field("Lowest, Hz", band.low, (low) => ({ band: { ...band, low } }))}
      {field("Highest, Hz", band.high, (high) => ({ band: { ...band, high } }))}
    </div>
  );
}
