/** Labels in a recording: who speaks when, what they say, and which sounds there are. */
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { markable } from "@/lib/labels";
import { Notice } from "@/ui";
import { useClasses, useEditor } from "../context";
import { EditorFrame, useSmall } from "../Frame";
import { Preparing } from "../Preparing";
import { Attributes, Card, Compare, ItemQuestions, Marks, Suggestions, useChosen } from "../panels";
import { useByHand, useIsReviewing, useSight } from "../review/hooks";
import { Channels } from "./Channels";
import { Keys } from "./Keys";
import { TallHandle } from "./LookFields";
import { AudioNext, Unlabeled } from "./Next";
import { mountOverview } from "./overview";
import { Signs } from "./Signs";
import { StretchValues } from "./StretchValues";
import { ThumbPlayer } from "./ThumbPlayer";
import { TimeFields } from "./Times";
import { Transcript } from "./Transcript";
import { Looking, Position, Transport } from "./Transport";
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
        bar={small && !isMarked && tape && <Looking />}
        play={tape && <Transport />}
        next={tape?.isMarked && <AudioNext />}
        corner={tape && <Looking />}
        panel={
          <>
            {small && (tape?.isMarked ? <ToCheck /> : <Suggestions />)}
            <Compare />
            {small && tape && <Details />}
            <Marks listed={false} />
            <ItemQuestions />
          </>
        }
      >
        {tape && <Work />}
      </EditorFrame>
    </TapeContext>
  );
}

/** The first row of the sheet of a phone: the next segment to check, and then that it is right. */
function ToCheck() {
  const tape = useTape();
  const isOpen = useEditor((s) =>
    [...s.selected].some((id) => s.labels.has(id) && tape.session.isToCheck(s.labels.get(id)!)),
  );
  return (
    <Suggestions
      onCheck={() => tape.check(false)}
      onRight={isOpen ? () => tape.finish(false) : undefined}
    />
  );
}

function Work() {
  const tape = useTape();
  useSight((sight) => sight?.range && tape.study({ start: sight.range[0], end: sight.range[1] }));
  useByHand("words", () => tape.enter());
  const isReviewing = useIsReviewing();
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
      {small && (
        <div className="flex min-h-10 shrink-0 items-center px-2">
          {/* In a review, the versions stand where a phone has its player otherwise. */}
          {tape.isMarked && !isReviewing ? (
            <>
              <Position />
              <Unlabeled />
            </>
          ) : (
            <Transport />
          )}
        </div>
      )}
      {/* Always as high: with every new row, the wave would move away under the pointer. */}
      {tape.isMarked && (
        <div
          className={cn(
            "flex h-2/5 min-h-54 flex-col border-t max-md:min-h-38",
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
      {spectrum && tooFar && <Notice className={shape} title="Zoom in to see the spectrogram" />}
      {spectrum && samples === "failed" && (
        <Notice tone="warn" className={shape} title="The spectrogram could not be made">
          Check your connection, or whether the file still exists, and open the task again.
        </Notice>
      )}
    </>
  );
}

/** On a phone, in the sheet: what the bar below the recording has on every other screen. */
function Details() {
  const tape = useTape();
  const classes = useClasses();
  const [label, more] = useChosen();
  const measures = useTapeState((s) => s.spectrum && s.lines.size > 0);
  const segment = label && !more && tape.segments.find((s) => s.id === label.id);
  if (!segment) return null;
  const owner = classes.get(label.class_id);
  return (
    <Card label="What is selected" title={tape.nameOf(segment)} className="shrink-0">
      <div className="space-y-3 px-4 pb-4">
        {owner && <Attributes owner={owner} labels={[label]} />}
        {!tape.parts && <TimeFields segment={segment} />}
        {measures && !tape.parts && <StretchValues segment={segment} />}
      </div>
    </Card>
  );
}
