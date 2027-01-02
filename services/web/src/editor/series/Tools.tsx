/** Playing, where there are cameras, and the time; how the recording looks; and its channels. */
import { ChevronDown, Pause, Play, RulerDimensionLine, StepBack, StepForward } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { count, plural } from "@/lib/format";
import {
  Button,
  Checkbox,
  Field,
  IconButton,
  Input,
  Menu,
  type Option,
  OptionList,
  Popover,
  Segmented,
  TextButton,
  Tooltip,
} from "@/ui";
import { Key } from "../canvas/Canvas";
import { useEditor } from "../context";
import { Corner } from "../WorkBar";
import { type Cameras, RATES } from "./clock";
import { useMayArrange } from "./LanesPanel";
import { perMillivolt } from "./paper";
import { usePlot, usePlotState } from "./usePlot";

const said = (rate: number) => ({ 0.25: "¼", 0.5: "½" })[rate] ?? String(rate);

/** The left end of the row below the recording. */
export function Playing({ cameras }: { cameras: Cameras | null }) {
  return (
    <>
      {cameras && <PlayButtons cameras={cameras} />}
      <Position />
    </>
  );
}

export function PlayButtons({ cameras, size = "sm" }: { cameras: Cameras; size?: "sm" | "md" }) {
  const playing = useStore(cameras.store, (s) => s.playing);
  const rate = useStore(cameras.store, (s) => s.rate);
  return (
    <>
      <IconButton
        icon={StepBack}
        label="One frame back"
        keys=","
        size={size}
        onClick={() => cameras.step(-1)}
      />
      <IconButton
        icon={playing ? Pause : Play}
        label={playing ? "Stop" : "Play"}
        keys="space"
        size={size}
        onClick={() => cameras.toggle()}
      />
      <IconButton
        icon={StepForward}
        label="One frame on"
        keys="."
        size={size}
        onClick={() => cameras.step(1)}
      />
      <Menu
        side="top"
        align="start"
        trigger={
          <Button
            size={size}
            variant="ghost"
            aria-label={`Speed: ${rate}`}
            className="num px-2 font-normal"
          >
            {said(rate)}×
          </Button>
        }
        items={RATES.map((r) => ({
          label: `${said(r)}×`,
          checked: r === rate,
          onSelect: () => cameras.setRate(r),
        }))}
      />
    </>
  );
}

/** The time at the cursor, and a way to another one. */
export function Position() {
  const plot = usePlot();
  const open = usePlotState((s) => s.going);
  const isThere = usePlotState((s) => s.copy !== null);
  if (!isThere || !plot.scale.isTime) return <Now />;
  return (
    <Popover
      open={open}
      onOpenChange={(going) => plot.set({ going })}
      side="top"
      className="w-76"
      trigger={
        <Button variant="ghost" size="sm" aria-label="Go to a time" className="px-0 font-normal">
          <Now />
        </Button>
      }
    >
      <GoTo onDone={() => plot.set({ going: false })} />
    </Popover>
  );
}

function GoTo({ onDone }: { onDone: () => void }) {
  const plot = usePlot();
  const byClock = usePlotState((s) => s.byClock);
  const [text, setText] = useState("");
  const [isWrong, setWrong] = useState(false);
  const { scale, parts, duration } = plot;
  const said = (ms: number) => scale.at(ms, 1000);
  const go = () => {
    const number = Number(text);
    const isPart = parts && Number.isInteger(number) && number >= 1 && number <= parts.count;
    const ms = isPart ? (number - 1) * parts.length : scale.read(text, plot.now, duration);
    if (ms === null) return setWrong(true);
    onDone();
    plot.goTo(ms);
  };
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
        go();
      }}
    >
      {scale.hasClock && (
        <Segmented
          aria-label="Which times are shown"
          value={byClock ? "clock" : "start"}
          onChange={(next) => plot.setByClock(next === "clock")}
          options={[
            { value: "clock", label: "Time of day" },
            { value: "start", label: "From the start" },
          ]}
        />
      )}
      <Field
        label={parts ? "Go to a time, or to the number of a part" : "Go to"}
        error={isWrong ? `Type a time from ${said(0)} to ${said(duration)}` : null}
        hint={`From ${said(0)} to ${said(duration)}`}
      >
        <div className="flex gap-2">
          <Input
            value={text}
            autoFocus
            className="num min-w-0 flex-1"
            placeholder={said(duration / 2)}
            onChange={(e) => {
              setText(e.target.value);
              setWrong(false);
            }}
          />
          <Button type="submit" variant="primary">
            Go
          </Button>
        </div>
      </Field>
    </form>
  );
}

/** The time at the cursor, or the part that is marked. Written directly in every frame. */
function Now() {
  const plot = usePlot();
  const text = useRef<HTMLSpanElement>(null);
  const rest = useRef<HTMLSpanElement>(null);
  useEffect(
    () =>
      plot.onFrame(() => {
        if (!text.current || !rest.current || !plot.copy) return;
        const { scale, view, inParts } = plot;
        const step = 1 / (view.scale || 1);
        let [said, note] = [scale.full(plot.now, step), ""];
        if (inParts) {
          const { marked, length, count: all } = inParts;
          const [first, last] = [marked.start / length + 1, marked.end / length].map(Math.round);
          const which = first === last ? count(first!) : `${count(first!)} to ${count(last!)}`;
          said = scale.between(marked.start, Math.min(plot.duration, marked.end), step);
          note = ` ${which} of ${count(all)}`;
        }
        if (text.current.textContent !== said) text.current.textContent = said;
        if (rest.current.textContent !== note) rest.current.textContent = note;
      }),
    [plot],
  );
  return (
    <span translate="no" className="num min-w-0 truncate whitespace-nowrap px-2">
      <span ref={text} data-position />
      <span ref={rest} className="ml-1 text-ink-3" />
    </span>
  );
}

export function Unlabeled() {
  const plot = usePlot();
  const labels = useEditor((s) => s.labels);
  const readOnly = useEditor((s) => s.readOnly);
  const copy = usePlotState((s) => s.copy);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the plot reads labels and copy itself
  const left = useMemo(() => plot.unlabeled.length, [plot, labels, copy]);
  if (!left || readOnly || (!labels.size && !plot.parts)) return null;
  return (
    <Tooltip content="Go to the next one" keys="g">
      <Button
        size="sm"
        variant="ghost"
        className="num min-w-0"
        data-unlabeled={left}
        onClick={() => plot.goToUnlabeled()}
      >
        {plural(left, "part")} without a label
      </Button>
    </Tooltip>
  );
}

/** The right end: zoom, measuring, and how the recording looks. */
export function SeriesCorner() {
  const plot = usePlot();
  const caliper = usePlotState((s) => s.caliper !== null);
  const isEcg = useIsEcg();
  return (
    <>
      {isEcg && (
        // Whoever reads an ECG measures all the time. In other recordings it is among the looks.
        <IconButton
          icon={RulerDimensionLine}
          label="Calipers: measure from one place to another"
          keys="k"
          pressed={caliper}
          onClick={() => plot.toggleCaliper()}
        />
      )}
      <Corner
        whole="Show the whole recording"
        zoom={{
          all: () => plot.showAll(),
          in: () => plot.zoom(1.5),
          out: () => plot.zoom(1 / 1.5),
        }}
      >
        <Looks />
      </Corner>
    </>
  );
}

/** Whether it was measured in millivolts, as an ECG is, and can be shown as if on paper. */
function useIsEcg(): boolean {
  const plot = usePlot();
  return usePlotState((s) => !!s.copy?.channels.some(perMillivolt)) && plot.scale.isTime;
}

function Looks() {
  const plot = usePlot();
  const readOnly = useEditor((s) => s.readOnly);
  const snap = usePlotState((s) => s.snap);
  const copy = usePlotState((s) => s.copy);
  const bare = usePlotState((s) => s.bare);
  const paper = usePlotState((s) => s.paper);
  const caliper = usePlotState((s) => s.caliper !== null);
  const isEcg = useIsEcg();
  usePlotState((s) => s.lanes); // and with them, how high each one is drawn
  return (
    <>
      <Checkbox checked={plot.isFitted} onChange={(on) => plot.fit(on ? "view" : "all")}>
        Fit to what is in view <Key keys="t" />
      </Checkbox>
      {!isEcg && copy && plot.scale.isTime && (
        <Checkbox checked={caliper} onChange={() => plot.toggleCaliper()}>
          Calipers, to measure <Key keys="k" />
        </Checkbox>
      )}
      {isEcg && (
        <Checkbox checked={paper} onChange={() => plot.togglePaper()}>
          As on paper, 25 mm/s <Key keys="y" />
        </Checkbox>
      )}
      {copy && plot.isFiltered && (
        <Checkbox checked={bare} onChange={(on) => plot.setBare(on)}>
          Without filters <Key keys="i" />
        </Checkbox>
      )}
      {!readOnly && plot.classes.length > 0 && !plot.inParts && (
        <Checkbox checked={snap} onChange={(snap) => plot.set({ snap })}>
          Snap to edges and peaks <Key keys="m" />
        </Checkbox>
      )}
    </>
  );
}

/** What is shown, which people change all the time. */
export function ChannelsButton() {
  const [open, setOpen] = useState(false);
  const copy = usePlotState((s) => s.copy);
  const shown = usePlotState((s) => s.lanes.reduce((sum, l) => sum + l.channels.length, 0));
  const all = copy?.channels.length ?? 0;
  const mayArrange = useMayArrange();
  if (!all || (all < 2 && !mayArrange)) return null;
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="center"
      className="flex w-80 flex-col p-0"
      trigger={
        <Button size="sm" variant="ghost" className="num">
          {shown === all ? plural(all, "channel") : `${shown} of ${all} channels`}
          <ChevronDown aria-hidden />
        </Button>
      }
    >
      <ChannelList onDone={() => setOpen(false)} />
    </Popover>
  );
}

/** Which channels are shown. */
export function ChannelList({ onDone }: { onDone?: () => void }) {
  const plot = usePlot();
  const copy = usePlotState((s) => s.copy);
  const lanes = usePlotState((s) => s.lanes);
  const look = usePlotState((s) => s.look);
  const shown = new Set(lanes.flatMap((l) => l.channels));
  const options: Option[] = (copy?.channels ?? []).map((c, i) => ({
    value: String(i),
    text: c.name,
    note: c.unit ?? undefined,
  }));
  const all = options.map((_, i) => i);
  const mayArrange = useMayArrange() && plot.scale.isTime;
  return (
    <>
      <OptionList
        className="max-h-80"
        placeholder="Show or hide a channel"
        stays
        chosen={new Set([...shown].map(String))}
        options={options}
        onPick={(value) => plot.hide([Number(value)], shown.has(Number(value)))}
      />
      <p className="flex gap-4 border-line border-t px-3 py-2">
        <TextButton onClick={() => plot.hide(all, false)}>Show all</TextButton>
        {(look.lanes.length > 0 || look.hidden.length > 0) && (
          <TextButton onClick={() => plot.resetLook()}>Arrange as at first</TextButton>
        )}
        {mayArrange && (
          <TextButton
            className="ml-auto"
            onClick={() => {
              plot.set({ arranging: true });
              onDone?.();
            }}
          >
            Set up for everybody
          </TextButton>
        )}
      </p>
    </>
  );
}
