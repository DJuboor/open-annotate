/** Labels in measurements over time: stretches and moments, on all channels or on some of them. */
import { useMemo, useState, useSyncExternalStore } from "react";
import { cn } from "@/lib/cn";
import { Notice } from "@/ui";
import { segmentsOf } from "../audio/segments";
import { useEditor, useSession } from "../context";
import { EditorFrame, useSmall } from "../Frame";
import { NotLoaded } from "../NotLoaded";
import {
  Classes,
  Compare,
  Inspector,
  ItemQuestions,
  LabelList,
  Relations,
  Suggestions,
  useRight,
} from "../panels";
import type { Label } from "../types";
import { CameraBand } from "./Cameras";
import type { Canvas } from "./canvas";
import { useAskedTime } from "./InAll";
import { Keys } from "./Keys";
import { LanesPanel, WHY } from "./LanesPanel";
import { NameBar, NameKey, NameLine } from "./Naming";
import type { Plot } from "./plot";
import { Stage } from "./Stage";
import { ThumbBar } from "./ThumbBar";
import { FoundBar, MarkBar, Position, Unlabeled, ViewBar } from "./Tools";
import { PlotContext, useNewPlot, usePlot, usePlotState } from "./usePlot";

export default function SeriesEditor() {
  const plot = useNewPlot();
  const small = useSmall();
  const isMarked = !!plot?.classes.length;
  const isArranging = useArranging(plot);
  return (
    <PlotContext value={plot}>
      <EditorFrame
        peek={isMarked ? 66 : undefined}
        thumb={isMarked ? (raise) => <ThumbBar raise={raise} /> : undefined}
        bar={plot && <ViewBar />}
        panel={
          isArranging ? (
            <PlotContext value={plot}>
              <LanesPanel />
            </PlotContext>
          ) : (
            <>
              <Suggestions />
              <Compare />
              <ItemQuestions />
              {!small && <Classes />}
              <Relations />
              {small && plot && <About plot={plot} />}
              {isMarked && plot && <Labels plot={plot} small={small} />}
              {small && <Classes />}
            </>
          )
        }
      >
        {plot && <Work />}
      </EditorFrame>
    </PlotContext>
  );
}

/** Whether the lanes of the project are being set up, which takes the place of the panel. */
function useArranging(plot: Plot | null): boolean {
  const never = () => () => {};
  return useSyncExternalStore(plot?.store.subscribe ?? never, () => !!plot?.state.arranging);
}

function Labels({ plot, small }: { plot: Plot; small: boolean }) {
  const labels = useEditor((s) => s.labels);
  const copy = usePlotState((s) => s.copy);
  usePlotState((s) => s.byClock); // the list says the same times as the ruler
  const order = useMemo(() => segmentsOf(labels).map((s) => s.label), [labels]);
  const show = (label: Label) => {
    if (label.kind !== "segment") return;
    plot.session.select([label.id]);
    plot.showSelection();
  };
  const { onRight } = useRight(show);
  return (
    <>
      <LabelList
        order={order}
        numbered={false}
        describe={(label) => {
          if (label.kind !== "segment" || !copy) return "";
          const { start_ms, end_ms } = label.data;
          const { scale } = plot;
          const step = 10 * (scale.axis.ms! / 1000);
          const isLong = scale.axis.kind === "date" && plot.duration > 86_400_000;
          const at = isLong ? scale.onDay(start_ms, step) : scale.at(start_ms, step);
          const when = end_ms > start_ms ? `${at}, ${scale.length(end_ms - start_ms)}` : at;
          return label.data.text ? `${label.data.text}, ${when}` : when;
        }}
        onOpen={show}
        empty={howToStart(plot, small)}
      />
      {!small && <About plot={plot} onRight={onRight} />}
    </>
  );
}

function howToStart(plot: Plot, small: boolean): string {
  const { classes, parts } = plot;
  const press = small ? "tap" : "click";
  if (parts && classes.some((c) => !plot.isInParts(c.id)))
    return small
      ? "Tap a stage for the marked part. For what happens in between, choose its class and rest a finger where it begins."
      : "Press the number of a stage for the marked part. For what happens in between, press its number where it begins and again where it ends.";
  if (parts)
    return small
      ? "Tap a class. It is for the marked part, and the next part follows."
      : "Press the number of a class. It is for the marked part, and the next part follows. Drag to mark several.";
  const drag = small ? "rest a finger on the recording and move it" : "drag over the recording";
  if (classes.every((c) => c.moments)) return `Choose a class and ${press} where it happens.`;
  const more = classes.some((c) => c.moments) ? ` For a moment, ${press} where it happens.` : "";
  return `Choose a class and ${drag}.${more}`;
}

function About({ plot, onRight }: { plot: Plot; onRight?: () => void }) {
  return (
    <Inspector
      belowList={!!onRight}
      onRight={onRight}
      details={(label) => <Details label={label} plot={plot} />}
    />
  );
}

/** When a label is, and on which channels. */
function Details({ label, plot }: { label: Label; plot: Plot }) {
  const session = useSession();
  const copy = usePlotState((s) => s.copy) && plot.source;
  usePlotState((s) => s.byClock);
  const readOnly = useEditor((s) => s.readOnly);
  if (label.kind !== "segment" || !copy) return null;
  const { start_ms: start, end_ms: end, channels } = label.data;
  const { scale } = plot;
  const own = new Set(channels ?? copy.channels.map((c) => c.name));
  const segment = segmentsOf(session.state.labels).find((s) => s.id === label.id);
  const fine = 1 / (plot.view.scale || 1) / 4;
  return (
    <div className="space-y-3">
      <NameLine label={label} />
      <p className="num text-caption text-ink-3">
        {end > start
          ? `${scale.between(start, end, fine)}, ${scale.length(end - start)}`
          : scale.full(start, fine)}
      </p>
      {copy.channels.length > 1 && (
        <div>
          <p className="mb-1.5 text-caption text-ink-3">
            {channels
              ? `On ${channels.length} of ${copy.channels.length} channels`
              : "On all channels"}
          </p>
          <div className="flex max-h-32 flex-wrap gap-1 overflow-y-auto">
            {copy.channels.map(({ name }) => (
              <button
                key={name}
                type="button"
                aria-pressed={own.has(name)}
                disabled={readOnly}
                onClick={() => {
                  if (!segment) return;
                  // From all channels, the first choice is the only one it is about.
                  const next = !channels
                    ? [name]
                    : own.has(name)
                      ? channels.filter((c) => c !== name)
                      : copy.channels.flatMap((c) =>
                          own.has(c.name) || c.name === name ? [c.name] : [],
                        );
                  plot.setChannels(segment, next);
                }}
                className={cn(
                  "max-w-full truncate rounded-full px-2.5 py-0.5 text-caption pointer-coarse:py-2",
                  channels && own.has(name)
                    ? "bg-accent-soft text-accent-ink"
                    : "bg-field text-ink-2",
                )}
              >
                {name}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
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

function Work() {
  const plot = usePlot();
  const small = useSmall();
  const [canvas, setCanvas] = useState<Canvas | null>(null);
  const failed = usePlotState((s) => s.failed);
  const trouble = usePlotState((s) => s.trouble);
  const isBusy = usePlotState((s) => s.found !== null || s.searching !== null);
  const isNaming = usePlotState((s) => s.naming !== null);
  const item = useEditor((s) => s.workspace.item);
  const isMarked = plot.classes.length > 0;
  useAskedTime();
  return (
    <div className="flex h-full flex-col bg-surface">
      {trouble && (
        <Notice tone="warn" className="rounded-none border-x-0 border-t-0">
          The server cannot be reached, so parts of the recording are coarse. It tries again by
          itself.
        </Notice>
      )}
      <CameraBand small={small} />
      <Stage small={small} isFailed={failed || item.state === "failed"} onCanvas={setCanvas} />
      <Missing />
      {small ? (
        isMarked &&
        !isNaming && (
          <div className="flex h-9 shrink-0 items-center border-line border-t px-1.5 text-caption">
            <Position />
            <Unlabeled />
          </div>
        )
      ) : isBusy ? (
        <FoundBar />
      ) : (
        !isNaming && <MarkBar />
      )}
      <NameBar small={small} />
      <NameKey />
      <Keys canvas={canvas} />
      {failed && item.state !== "failed" && (
        <NotLoaded retry={() => void plot.load()}>
          This recording could not be loaded. Check your connection, or whether the file still
          exists.
        </NotLoaded>
      )}
    </div>
  );
}
