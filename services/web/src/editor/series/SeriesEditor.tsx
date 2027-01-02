/** Labels in measurements over time: stretches and moments, on all channels or on some of them. */
import { SquareSplitVertical } from "lucide-react";
import { type ReactNode, useMemo, useState, useSyncExternalStore } from "react";
import { Notice } from "@/ui";
import { segmentsOf } from "../audio/segments";
import { useClasses, useEditor, useSession } from "../context";
import { Divider, EditorFrame, ToolButton, useSmall } from "../Frame";
import { Hint } from "../Hint";
import { NotLoaded } from "../NotLoaded";
import {
  Attributes,
  Card,
  Compare,
  ItemQuestions,
  LinkButton,
  Marks,
  Models,
  SameButton,
  Suggestions,
  useChosen,
  useFinder,
  useRight,
} from "../panels";
import { useToCheck } from "../panels/toCheck";
import { useByHand, useSight } from "../review/hooks";
import { CALLS, CallsContext } from "../review/words";
import type { Label, Labels } from "../types";
import { CameraBand, useCameras } from "./Cameras";
import type { Canvas } from "./canvas";
import type { Cameras } from "./clock";
import { useSeriesHelps } from "./Finding";
import { useAskedTime } from "./InAll";
import { Keys } from "./Keys";
import { LanesPanel, WHY } from "./LanesPanel";
import { NameBar, NameLine } from "./Naming";
import { SeriesNext, useHow } from "./Next";
import type { Plot } from "./plot";
import { Stage } from "./Stage";
import { ThumbBar } from "./ThumbBar";
import { ChannelsButton, Playing, Position, SeriesCorner, Unlabeled } from "./Tools";
import { PlotContext, useNewPlot, usePlot, usePlotState } from "./usePlot";
import { When } from "./When";

const inTime = (labels: Labels): Label[] => segmentsOf(labels).map((s) => s.label);

export default function SeriesEditor() {
  const plot = useNewPlot();
  const cameras = useCameras(plot);
  const small = useSmall();
  const isMarked = !!plot?.classes.length;
  const isArranging = useArranging(plot);
  const finder = useFinder();
  useSight(
    plot && ((sight) => sight?.range && plot.study({ start: sight.range[0], end: sight.range[1] })),
  );
  useByHand("words", ({ id }) => plot?.set({ naming: { id, writing: false } }));
  const { onRight, onCheck } = useRight(
    (label) => label && plot?.lookAt(label.id),
    () => !!plot?.isBusy,
    inTime,
  );
  return (
    <PlotProvider plot={plot}>
      <EditorFrame
        peek={isMarked ? 66 : undefined}
        thumb={isMarked ? (raise) => <ThumbBar cameras={cameras} raise={raise} /> : undefined}
        bar={plot && <ChannelsButton />}
        tools={plot && isMarked && <SeriesTools finder={finder} />}
        play={plot && <Playing cameras={cameras} />}
        corner={plot && <SeriesCorner />}
        next={
          plot &&
          isMarked && (
            <SeriesNext cameras={cameras} finder={finder} onRight={onRight} onCheck={onCheck} />
          )
        }
        panel={
          isArranging ? (
            <LanesPanel />
          ) : (
            <>
              {small && <Suggestions {...{ finder, onCheck, onRight }} />}
              <Compare />
              {small && plot && <Chosen />}
              {isMarked && plot && <Marked />}
              <ItemQuestions />
            </>
          )
        }
      >
        {plot && <Work cameras={cameras} />}
      </EditorFrame>
    </PlotProvider>
  );
}

/** Gives the editor its plot, and a review the way in which this recording writes a time. */
function PlotProvider({ plot, children }: { plot: Plot | null; children: ReactNode }) {
  const never = () => () => {};
  const scale = useSyncExternalStore(plot?.store.subscribe ?? never, () => plot?.scale);
  const calls = useMemo(() => {
    const timeAt = (ms: number, step: number) => plot!.timeOf(ms, step);
    return scale ? { ...CALLS, timeAt } : CALLS;
  }, [plot, scale]);
  return (
    <PlotContext value={plot}>
      <CallsContext value={calls}>{children}</CallsContext>
    </PlotContext>
  );
}

/** Whether the lanes of the project are being set up, which takes the place of the panel. */
function useArranging(plot: Plot | null): boolean {
  const never = () => () => {};
  return useSyncExternalStore(plot?.store.subscribe ?? never, () => !!plot?.state.arranging);
}

/** The modes for marking, and everything that marks by itself. */
function SeriesTools({ finder }: { finder: ReturnType<typeof useFinder> }) {
  const plot = usePlot();
  const alone = usePlotState((s) => s.alone);
  const lanes = usePlotState((s) => s.lanes.length);
  const helps = useSeriesHelps();
  useEditor((s) => s.activeClass);
  // Whole parts, such as stages of sleep, need no tools. Where other classes do, the room for them
  // stays, so that the recording does not move when somebody changes the class.
  const hasOthers = plot.classes.some((c) => !plot.isInParts(c.id));
  return (
    <>
      {hasOthers && <span hidden />}
      {lanes > 1 && hasOthers && (
        <>
          <ToolButton
            icon={SquareSplitVertical}
            label="Mark only the channel under the pointer"
            keys="o"
            active={alone}
            disabled={!!plot.inParts}
            onClick={() => plot.set({ alone: !alone })}
          />
          <Divider />
        </>
      )}
      <Models
        finder={finder}
        helps={helps}
        place={() => ({ start_ms: plot.shown.start, end_ms: plot.shown.end })}
      />
    </>
  );
}

/** What is marked, in the order of time. */
function Marked() {
  const plot = usePlot();
  const labels = useEditor((s) => s.labels);
  const isThere = usePlotState((s) => s.copy !== null);
  usePlotState((s) => s.byClock); // the list says the same times as the ruler
  const order = useMemo(() => inTime(labels), [labels]);
  const dataOf = (label: Label) => (isThere && label.kind === "segment" ? label.data : null);
  const startOf = (label: Label) => {
    const data = dataOf(label);
    return data && plot.timeOf(data.start_ms);
  };
  return (
    <Marks
      order={order}
      describe={(label) => dataOf(label)?.text}
      instead={startOf}
      note={(label) => {
        const data = dataOf(label);
        if (data?.text) return startOf(label);
        return data && data.end_ms > data.start_ms
          ? plot.scale.length(data.end_ms - data.start_ms)
          : null;
      }}
      onPick={(label) => plot.lookAt(label.id)}
      onOpen={() => plot.showSelection()}
    />
  );
}

/** On a phone, in the sheet: what can be said about the selected label. */
function Chosen() {
  const session = useSession();
  const classes = useClasses();
  const readOnly = useEditor((s) => s.readOnly);
  const chosen = useChosen();
  const [label, more] = chosen;
  const owner = label && classes.get(label.class_id);
  if (!label || more || label.kind !== "segment") return null;
  return (
    <Card
      title={session.nameOf(label.class_id)}
      actions={
        !readOnly && (
          <>
            <SameButton size="md" />
            <LinkButton size="md" />
          </>
        )
      }
      className="shrink-0"
    >
      <div className="space-y-3 px-3.5 pb-3.5">
        <NameLine label={label} />
        {owner && <Attributes owner={owner} labels={chosen} />}
        <When label={label} />
      </div>
    </Card>
  );
}

/** Lanes of the project that this recording cannot show. */
function Missing() {
  const missing = usePlotState((s) => s.missing);
  const of = (problem: "missing" | "rates") =>
    missing.filter((p) => p.problem === problem).map((p) => p.lane.name);
  const [absent, uneven] = [of("missing"), of("rates")];
  if (!missing.length) return null;
  const said = [
    absent.length && `${WHY.missing}: ${absent.join(", ")}`,
    uneven.length && `${uneven.join(", ")}: ${WHY.rates.toLowerCase()}`,
  ]
    .filter(Boolean)
    .join(". ");
  return (
    <p
      title={said}
      data-missing
      className="flex min-h-7 shrink-0 items-center border-line border-t px-4 text-caption text-ink-2 max-sm:px-3 max-sm:py-1"
    >
      <span className="sm:truncate">{said}</span>
    </p>
  );
}

function Work({ cameras }: { cameras: Cameras | null }) {
  const plot = usePlot();
  const small = useSmall();
  const [canvas, setCanvas] = useState<Canvas | null>(null);
  const failed = usePlotState((s) => s.failed);
  const trouble = usePlotState((s) => s.trouble);
  const isNaming = usePlotState((s) => s.naming !== null);
  const item = useEditor((s) => s.workspace.item);
  const how = useHow(cameras, small);
  const { hasPlaces } = useToCheck();
  useAskedTime();
  return (
    <div className="flex h-full flex-col bg-surface">
      {trouble && (
        <Notice tone="warn" className="rounded-none border-x-0 border-t-0">
          No connection. Parts of the recording are coarse until it is back.
        </Notice>
      )}
      {cameras && <CameraBand cameras={cameras} small={small} />}
      <Stage small={small} isFailed={failed || item.state === "failed"} onCanvas={setCanvas} />
      <Missing />
      {small && !cameras && plot.classes.length > 0 && !isNaming && (
        <div className="flex h-11 shrink-0 items-center justify-between border-line border-t px-1.5">
          <Position />
          <Unlabeled />
        </div>
      )}
      {small && isNaming && <NameBar small />}
      {small && <Hint text={hasPlaces ? "" : how} busy={false} once />}
      <Keys canvas={canvas} />
      {failed && item.state !== "failed" && (
        <NotLoaded retry={() => void plot.load()}>
          This recording did not load. Is its file still there?
        </NotLoaded>
      )}
    </div>
  );
}
