/** The buttons of the editor: for the view in the top bar, for marking below the channels. */
import {
  ArrowLeftToLine,
  ArrowRightToLine,
  ChevronDown,
  FoldVertical,
  Funnel,
  FunnelX,
  Grid3x3,
  Magnet,
  Maximize,
  Merge,
  Minus,
  Plus,
  RulerDimensionLine,
  ScanSearch,
  SlidersHorizontal,
  Split,
  SquareSplitVertical,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { count, plural } from "@/lib/format";
import { countAt, shareOf } from "@/pages/projects/rest/share";
import {
  Button,
  Field,
  IconButton,
  Input,
  type Option,
  OptionList,
  Popover,
  Segmented,
  Select,
  TextButton,
  Tooltip,
} from "@/ui";
import { PartHint } from "../audio/PartHint";
import { useEditor } from "../context";
import { Divider } from "../Frame";
import { NextButton } from "./Cameras";
import { useInAll } from "./InAll";
import { useMayArrange } from "./LanesPanel";
import { perMillivolt } from "./paper";
import { usePlot, usePlotState } from "./usePlot";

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
        <button
          type="button"
          aria-label="Go to a time"
          className="flex h-8 min-w-0 items-center rounded-sm hover:bg-hover data-[state=open]:bg-hover pointer-coarse:h-11"
        >
          <Now />
        </button>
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

/** The time at the cursor, or how long what is selected lasts. Written directly in every frame. */
function Now() {
  const plot = usePlot();
  const text = useRef<HTMLSpanElement>(null);
  const rest = useRef<HTMLSpanElement>(null);
  useEffect(
    () =>
      plot.onFrame(() => {
        if (!text.current || !rest.current || !plot.copy) return;
        const { scale, selected, view, inParts } = plot;
        const step = 1 / (view.scale || 1);
        if (inParts) {
          const { marked, length, count: all } = inParts;
          const said = scale.between(marked.start, Math.min(plot.duration, marked.end), step);
          const [first, last] = [marked.start / length + 1, marked.end / length].map(Math.round);
          const which = first === last ? count(first!) : `${count(first!)} to ${count(last!)}`;
          const note = `${which} of ${count(all)}`;
          if (text.current.textContent !== said) text.current.textContent = said;
          if (rest.current.textContent !== note) rest.current.textContent = note;
          return;
        }
        const [one, more] = selected;
        const isStretch = one && !more && one.end > one.start;
        const said = isStretch
          ? scale.between(one.start, one.end, step)
          : scale.full(one && !more ? one.start : plot.now, step);
        const note = isStretch ? scale.length(one.end - one.start) : "";
        if (text.current.textContent !== said) text.current.textContent = said;
        if (rest.current.textContent !== note) rest.current.textContent = note;
      }),
    [plot],
  );
  return (
    <span translate="no" className="num min-w-0 truncate whitespace-nowrap px-2">
      <span ref={text} data-position /> <span ref={rest} className="ml-1 text-ink-3" />
    </span>
  );
}

export function MarkBar() {
  const plot = usePlot();
  const readOnly = useEditor((s) => s.readOnly);
  const isOpen = usePlotState((s) => s.draft !== null);
  const one = useEditor((s) => s.selected.size === 1);
  const some = useEditor((s) => s.selected.size > 0);
  const active = useEditor((s) => s.activeClass);
  usePlotState((s) => s.copy); // whether it has parts is known with the recording
  const isMoment = plot.isMoment(active ?? undefined);
  return (
    <div className="flex h-13 shrink-0 items-center gap-1 overflow-hidden border-line border-t px-3">
      <Position />
      {!readOnly && plot.inParts && (
        <>
          <Divider vertical />
          <PartHint parts={plot.parts!} />
        </>
      )}
      {!readOnly && !plot.inParts && plot.classes.length > 0 && (
        <>
          <Divider vertical />
          <NextButton />
          <IconButton
            icon={ArrowLeftToLine}
            label={
              isMoment
                ? "Mark a moment at the cursor"
                : isOpen
                  ? "End it at the cursor and start the next"
                  : "Start a label at the cursor"
            }
            keys="a"
            pressed={isOpen}
            onClick={() => plot.mark()}
          />
          <IconButton
            icon={ArrowRightToLine}
            label="End it at the cursor"
            keys="d"
            disabled={!isOpen && !one}
            onClick={() => plot.end()}
          />
          <IconButton
            icon={Split}
            label="Split at the cursor"
            keys="s"
            onClick={() => plot.split()}
          />
          <IconButton
            icon={Merge}
            label="Join with the next of its class"
            keys="j"
            disabled={!some}
            onClick={() => plot.join()}
          />
          <Divider vertical />
          <Tooltip
            content={
              one
                ? "Proposes a label everywhere else that looks like the selected one"
                : "Select a label first. Then everything that looks like it is proposed"
            }
            keys="shift+j"
          >
            <Button
              size="sm"
              variant="ghost"
              icon={ScanSearch}
              disabled={!one}
              onClick={() => void plot.findRest()}
            >
              Find the rest
            </Button>
          </Tooltip>
          <InAllButton />
          <RuleButton />
        </>
      )}
      <Unlabeled />
    </div>
  );
}

/** After "Find the rest", for those who may fill the other recordings with suggestions. */
function InAllButton() {
  const inAll = useInAll();
  return (
    inAll && (
      <Tooltip
        content={
          inAll.isReady
            ? "Looks in the other recordings for what looks like the selected label. You see it before anything is suggested"
            : "Select a label first. Then the other recordings are searched for its like"
        }
        keys="shift+k"
      >
        <Button
          size="sm"
          variant="ghost"
          disabled={!inAll.isReady}
          loading={inAll.isPending}
          onClick={inAll.run}
        >
          In all recordings
        </Button>
      </Tooltip>
    )
  );
}

export function Unlabeled() {
  const plot = usePlot();
  const labels = useEditor((s) => s.labels);
  const copy = usePlotState((s) => s.copy);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the plot reads labels and copy itself
  const left = useMemo(() => plot.unlabeled.length, [plot, labels, copy]);
  if (!left || (!labels.size && !plot.parts)) return null;
  return (
    <Tooltip content="Go to the next one" keys="g">
      <TextButton
        className="mr-1 ml-auto min-w-0 truncate pointer-coarse:py-2.5"
        data-unlabeled={left}
        onClick={() => plot.goToUnlabeled()}
      >
        {plural(left, "part")} without a label
      </TextButton>
    </Tooltip>
  );
}

function RuleButton() {
  const plot = usePlot();
  const open = usePlotState((s) => s.ruling);
  return (
    <Popover
      open={open}
      onOpenChange={(ruling) => plot.set({ ruling })}
      className="w-76"
      side="top"
      trigger={
        <Button size="sm" variant="ghost" icon={SlidersHorizontal}>
          Above or below
        </Button>
      }
    >
      <RuleForm onDone={() => plot.set({ ruling: false })} />
    </Popover>
  );
}

/** One line in words: where a channel is above or below a value for at least so long. */
export function RuleForm({ onDone }: { onDone: () => void }) {
  const plot = usePlot();
  const { copy, lanes } = plot.state;
  const under = lanes[Math.min(plot.lane, lanes.length - 1)]?.channels[0] ?? 0;
  const [channel, setChannel] = useState(String(under));
  const { name, unit, typical } = copy!.channels[Number(channel)]!;
  const [side, setSide] = useState<"above" | "below">("above");
  const guess = side === "above" ? typical[1] : typical[0];
  const [value, setValue] = useState<string | null>(null);
  const [long, setLong] = useState("");
  const said = value ?? String(Number(guess.toPrecision(3)));
  const limit = Number(said.replace(",", "."));
  const { isTime, axis } = plot.scale;
  const lasting = Number(long.replace(",", ".") || 0) * (isTime ? 1000 : axis.ms!);
  const isRight = said.trim() !== "" && Number.isFinite(limit) && lasting >= 0;
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation(); // the form of a dialog around it must not hear of it
        if (!isRight) return;
        onDone();
        void plot.findWhere({
          channel: Number(channel),
          above: side === "above",
          value: limit,
          atLeast: lasting,
        });
      }}
    >
      <p className="text-ink-2">Propose a label wherever</p>
      <Select
        aria-label="Channel"
        value={channel}
        onChange={(next) => {
          setChannel(next);
          setValue(null);
        }}
        options={copy!.channels.map((c, i) => ({ value: String(i), label: c.name }))}
      />
      <div className="flex items-center gap-2">
        <span>is</span>
        <Segmented
          aria-label="Above or below"
          value={side}
          onChange={setSide}
          options={[
            { value: "above", label: "above" },
            { value: "below", label: "below" },
          ]}
        />
        <Input
          aria-label={`Value of ${name}`}
          value={said}
          inputMode="decimal"
          onChange={(e) => setValue(e.target.value)}
          className="num min-w-0 flex-1"
        />
        {unit && <span className="shrink-0 text-ink-3">{unit}</span>}
      </div>
      <Field label={isTime ? "For at least, in seconds" : `For at least, ${axis.unit ?? "rows"}`}>
        <Input
          value={long}
          inputMode="decimal"
          placeholder="0"
          onChange={(e) => setLong(e.target.value)}
          className="num"
        />
      </Field>
      <Button type="submit" variant="primary" disabled={!isRight} className="w-full">
        Find them
      </Button>
    </form>
  );
}

/** What a search found, in place of the buttons for marking until somebody decides. */
export function FoundBar({ small = false }: { small?: boolean }) {
  const plot = usePlot();
  const found = usePlotState((s) => s.found);
  const searching = usePlotState((s) => s.searching);
  const name = useEditor(
    (s) => s.workspace.label_schema.classes?.find((c) => c.id === found?.classId)?.name,
  );
  const shape = "flex shrink-0 items-center gap-2 border-line border-t bg-accent-soft px-3";
  if (searching !== null)
    return (
      <div className={`${shape} ${small ? "h-24" : "h-13"}`} role="status">
        <span className="min-w-0 flex-1 px-1">Looking through the recording</span>
        <span className="h-1.5 w-32 overflow-hidden rounded-full bg-pressed">
          <span
            className="block h-full rounded-full bg-accent"
            style={{ width: `${searching * 100}%` }}
          />
        </span>
        <Button size="sm" onClick={() => plot.dismiss()}>
          Stop
        </Button>
      </div>
    );
  if (!found) return null;
  const kept = plot.proposed.length;
  const all = found.places.length;
  const text = !all
    ? "Nothing else was found"
    : found.isSorted && !kept
      ? found.areLabeled
        ? "All that look like this one have a label"
        : "Nothing looks much like this one"
      : found.isSorted
        ? `${count(kept)} more ${kept === 1 ? "looks" : "look"} like this one`
        : plural(kept, "place");
  const slider = found.isSorted && all > 1 && (
    <label className="flex min-w-0 flex-1 items-center gap-2 text-ink-2">
      <span className="shrink-0 text-caption">Fewer</span>
      <input
        type="range"
        aria-label="How many to keep"
        min={0}
        max={1000}
        value={shareOf(found.taken, all)}
        onChange={(e) => plot.take(countAt(e.target.valueAsNumber, all))}
        className="h-8 min-w-0 flex-1 accent-(--accent) pointer-coarse:h-11"
      />
      <span className="shrink-0 text-caption">More</span>
    </label>
  );
  const buttons = (
    <>
      {found.isSorted && !small && <InAllButton />}
      {all > 0 && (
        <Button size="sm" variant="ghost" onClick={() => plot.goToProposal(1)}>
          Next
        </Button>
      )}
      <Tooltip content="Leave the recording as it is" keys="escape">
        <Button size="sm" onClick={() => plot.dismiss()}>
          {all ? "Dismiss" : "Close"}
        </Button>
      </Tooltip>
      {all > 0 && (
        <Tooltip content={`Label them ${name}`} keys="enter">
          <Button size="sm" variant="primary" disabled={!kept} onClick={() => plot.keep()}>
            Keep {count(kept)}
          </Button>
        </Tooltip>
      )}
    </>
  );
  if (small)
    return (
      <div className="shrink-0 space-y-1 bg-accent-soft px-3 py-2">
        <div className="flex items-center gap-2" role="status">
          <span className="num min-w-0 flex-1 truncate font-[560]">{text}</span>
        </div>
        <div className="flex">{slider}</div>
        <div className="flex justify-end gap-2">{buttons}</div>
      </div>
    );
  return (
    <div className={`${shape} h-13`}>
      <span className="num shrink-0 px-1 font-[560]" role="status">
        {text}
      </span>
      {slider ? (
        <span className="mx-2 flex max-w-96 min-w-0 flex-1">{slider}</span>
      ) : (
        <span className="flex-1" />
      )}
      <span className="ml-auto flex shrink-0 gap-2">{buttons}</span>
    </div>
  );
}

/** Zoom, and how channels are shown, for the top bar. */
export function ViewBar() {
  const plot = usePlot();
  const readOnly = useEditor((s) => s.readOnly);
  const snap = usePlotState((s) => s.snap);
  const alone = usePlotState((s) => s.alone);
  const lanes = usePlotState((s) => s.lanes);
  const copy = usePlotState((s) => s.copy);
  const bare = usePlotState((s) => s.bare);
  const paper = usePlotState((s) => s.paper);
  const caliper = usePlotState((s) => s.caliper !== null);
  useEditor((s) => s.activeClass);
  const isMarked = !readOnly && plot.classes.length > 0 && !plot.inParts;
  const isFitted = lanes.length > 0 && plot.isFitted;
  return (
    <>
      <IconButton icon={Minus} label="Zoom out" keys="-" onClick={() => plot.zoom(1 / 1.5)} />
      <IconButton icon={Plus} label="Zoom in" keys="+" onClick={() => plot.zoom(1.5)} />
      <IconButton
        icon={Maximize}
        label="Show the whole recording"
        keys="f"
        onClick={() => plot.showAll()}
      />
      <Divider vertical />
      <ChannelsButton />
      <IconButton
        icon={FoldVertical}
        label="Fit the height to what is in view"
        keys="t"
        pressed={isFitted}
        onClick={() => plot.fit(isFitted ? "all" : "view")}
      />
      {copy && plot.isFiltered && (
        <IconButton
          icon={bare ? FunnelX : Funnel}
          label={bare ? "Turn the filters on again" : "Turn the filters off for a look"}
          keys="i"
          pressed={bare}
          onClick={() => plot.setBare(!bare)}
        />
      )}
      {copy && plot.scale.isTime && (
        <IconButton
          icon={RulerDimensionLine}
          label="Calipers: click where to measure from, and where to"
          keys="k"
          pressed={caliper}
          onClick={() => plot.toggleCaliper()}
        />
      )}
      {copy?.channels.some(perMillivolt) && plot.scale.isTime && (
        <IconButton
          icon={Grid3x3}
          label="As large as on paper, 25 mm/s and 10 mm/mV"
          keys="y"
          pressed={paper}
          onClick={() => plot.togglePaper()}
        />
      )}
      {isMarked && (
        <>
          {lanes.length > 1 && (
            <IconButton
              icon={SquareSplitVertical}
              label="Mark only the channel under the pointer"
              keys="o"
              pressed={alone}
              onClick={() => plot.set({ alone: !alone })}
            />
          )}
          <IconButton
            icon={Magnet}
            label="Snap to other edges, and moments to the highest point"
            keys="m"
            pressed={snap}
            onClick={() => plot.set({ snap: !snap })}
          />
        </>
      )}
    </>
  );
}

function ChannelsButton() {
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
