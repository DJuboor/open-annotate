/** Labels in a recording: who speaks when, what they say, and which sounds there are. */
import { useContext, useEffect, useRef, useState } from "react";
import { clock, plural } from "@/lib/format";
import { markable } from "@/lib/labels";
import { Notice } from "@/ui";
import { useEditor, useSession } from "../context";
import { EditorFrame, useSmall } from "../Frame";
import { Classes, Compare, Inspector, ItemQuestions, Relations } from "../panels";
import { Suggestions } from "../panels/Suggestions";
import { needsSpeaker } from "../required";
import type { Label } from "../types";
import { Channels } from "./Channels";
import { Keys } from "./Keys";
import { mountOverview } from "./overview";
import { LONGEST } from "./samples";
import { ThumbPlayer } from "./ThumbPlayer";
import { Transcript } from "./Transcript";
import { Now, Transport, ViewBar } from "./Transport";
import { TapeContext, useNewTape, useTape, useTapeState } from "./useTape";
import { Wave } from "./wave";

export default function AudioEditor() {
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
            <Inspector details={(label) => <Times label={label} />} />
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
        </div>
      </div>
      {small && tape.isMarked ? <Now /> : <Transport />}
      {tape.isMarked && <Transcript />}
      <Keys wave={wave} />
    </div>
  );
}

/** What does not work with this recording, and why. */
function Problems() {
  const failed = useTapeState((s) => s.sound === "failed");
  const noPeaks = useTapeState((s) => s.peaks === null);
  const samples = useTapeState((s) => s.samples);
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
      {spectrum && samples === "too long" && (
        <Notice className={shape} title="This recording is too long for the spectrogram">
          Browsers can only decode a file as a whole, so it works for up to {LONGEST / 60_000}{" "}
          minutes.
        </Notice>
      )}
      {spectrum && samples === "failed" && (
        <Notice tone="warn" className={shape} title="The spectrogram could not be made">
          This browser could not decode the file.
        </Notice>
      )}
    </>
  );
}

/** Exact times of a segment, and moving its edges by hand. */
function Times({ label }: { label: Label }) {
  const session = useSession();
  const tape = useContext(TapeContext);
  const small = useSmall();
  if (label.kind !== "segment") return null;
  const { start_ms, end_ms } = label.data;
  const { duration_ms } = session.state.workspace.item;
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
      {tape && segment && (
        <p className="text-caption text-ink-2">
          {small ? "Tap its name in the list" : "Hold Shift with the digit of a speaker"} to say it
          for {plural(tape.ofSameVoice(segment).length, "segment")} of {tape.nameOf(segment)}.
        </p>
      )}
    </>
  );
}
