/**
 * What everybody in a project sees of its recordings: which lanes, in which order, with which
 * filters. It stands beside the recording, which follows every change at once.
 */
import { ArrowDown, ArrowUp, ChevronDown, Plus, Trash2, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { api, http } from "@/api/client";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import {
  Button,
  Field,
  IconButton,
  Input,
  Segmented,
  Select,
  Spinner,
  Textarea,
  TextButton,
  toast,
  toastError,
} from "@/ui";
import { useClasses, useSession } from "../context";
import { useEditorActions } from "../Frame";
import { AsideHeader } from "../panels/History";
import type { Channel } from "./copy";
import {
  average,
  bipolar,
  everyChannel,
  filtersOf,
  type LaneSource,
  leads,
  type Planned,
  type ProjectLane,
  planned,
} from "./lanes";
import { usePlot } from "./usePlot";

const SHOWS: { value: ProjectLane["shows"]; label: string }[] = [
  { value: "line", label: "The signal" },
  { value: "change", label: "How fast it changes" },
  { value: "power", label: "Strength of a band" },
  { value: "spectrogram", label: "Spectrogram" },
  { value: "rate", label: "Heart rate from the labels" },
];
const BANDS: [string, [number, number]][] = [
  ["Delta", [0.5, 4]],
  ["Theta", [4, 8]],
  ["Alpha", [8, 13]],
  ["Sigma", [11, 16]],
  ["Beta", [16, 30]],
];

/** Whether somebody may set up what all see, or tries a label schema that they are writing. */
export function useMayArrange(): boolean {
  const { permissions, onLanes } = useEditorActions();
  return !!onLanes || permissions.includes("project.manage");
}

export function LanesPanel() {
  const plot = usePlot();
  const session = useSession();
  const { onLanes } = useEditorActions();
  const [before] = useState(plot.projectLanes);
  const [lanes, setLanes] = useState<readonly ProjectLane[]>(before);
  const [open, setOpen] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const { channels } = plot.source!;
  const all = planned(lanes, channels);
  const isChanged = JSON.stringify(lanes) !== JSON.stringify(before);

  const change = (next: readonly ProjectLane[]) => {
    setLanes(next);
    plot.showLanes(next);
  };
  const close = () => {
    if (isChanged) plot.showLanes(before);
    plot.set({ arranging: false });
  };
  const save = async () => {
    setBusy(true);
    const { workspace } = session.state;
    try {
      if (onLanes) onLanes([...lanes]);
      else
        await http.PUT("/projects/{project_id}/lanes", {
          params: { path: { project_id: workspace.project.id } },
          body: { lanes: [...lanes] },
        });
      const label_schema = { ...workspace.label_schema, lanes: [...lanes] };
      session.store.setState({ workspace: { ...session.state.workspace, label_schema } });
      plot.set({ arranging: false });
      if (!onLanes) toast("Everybody in this project sees these channels now");
    } catch (error) {
      toastError(error);
    }
    setBusy(false);
  };
  const edit = (at: number, lane: ProjectLane) =>
    change(lanes.map((old, i) => (i === at ? lane : old)));
  const move = (at: number, by: 1 | -1) => {
    const next = [...lanes];
    [next[at], next[at + by]] = [next[at + by]!, next[at]!];
    change(next);
    setOpen(at + by);
  };
  const add = () => {
    const names = new Set(lanes.map((l) => l.name));
    const unused = channels.find((c) => !names.has(c.name)) ?? channels[0]!;
    let name = unused.name;
    for (let n = 2; names.has(name); n++) name = `${unused.name} ${n}`;
    change([...lanes, { ...everyChannel([unused])[0]!, name }]);
    setOpen(lanes.length);
  };
  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label="Channels for everybody">
      <AsideHeader title="Channels for everybody" onClose={close} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {lanes.length === 0 ? (
          <Sets channels={channels} onPick={change} />
        ) : (
          <>
            <ol className="border-t">
              {all.map((p, i) => (
                <LaneRow
                  key={i}
                  plan={p}
                  isOpen={open === i}
                  onOpen={() => setOpen(open === i ? null : i)}
                >
                  <LaneForm
                    plan={p}
                    channels={channels}
                    taken={new Set(lanes.flatMap((l, k) => (k === i ? [] : [l.name])))}
                    onChange={(lane) => edit(i, lane)}
                  />
                  <div className="mt-4 flex items-center gap-1">
                    <IconButton
                      icon={ArrowUp}
                      label="Move up"
                      disabled={!i}
                      onClick={() => move(i, -1)}
                    />
                    <IconButton
                      icon={ArrowDown}
                      label="Move down"
                      disabled={i === lanes.length - 1}
                      onClick={() => move(i, 1)}
                    />
                    <IconButton
                      icon={Trash2}
                      label="Remove this channel"
                      className="ml-auto"
                      onClick={() => {
                        change(lanes.filter((_, k) => k !== i));
                        setOpen(null);
                      }}
                    />
                  </div>
                </LaneRow>
              ))}
            </ol>
            <div className="flex items-center justify-between px-2.5 py-2">
              <Button size="sm" variant="ghost" icon={Plus} onClick={add}>
                Add a channel
              </Button>
              <TextButton
                className="px-1.5 pointer-coarse:py-2.5"
                onClick={() => {
                  change([]);
                  setOpen(null);
                }}
              >
                Remove all
              </TextButton>
            </div>
          </>
        )}
      </div>
      <footer className="flex shrink-0 gap-2 border-t p-3">
        <Button className="flex-1" onClick={close}>
          Cancel
        </Button>
        <Button
          variant="primary"
          className="flex-1"
          disabled={!isChanged}
          loading={busy}
          onClick={() => void save()}
        >
          {onLanes ? "Use them" : "Save for everybody"}
        </Button>
      </footer>
    </section>
  );
}

/** What people begin with, and how much of it this recording has. */
function Sets({
  channels,
  onPick,
}: {
  channels: readonly Channel[];
  onPick: (lanes: ProjectLane[]) => void;
}) {
  const { data, error } = api.useQuery(
    "get",
    "/schema-templates",
    {},
    { staleTime: Number.POSITIVE_INFINITY },
  );
  const sleep = data?.find((t) => t.id === "sleep-study")?.label_schema.lanes ?? [];
  const sets = [
    {
      name: "A night of sleep",
      note: "As the American Academy of Sleep Medicine asks for",
      of: sleep,
    },
    {
      name: "EEG, bipolar",
      note: "Each electrode minus the next, from front to back",
      of: bipolar(),
    },
    { name: "EEG, common average", note: "Each electrode minus the mean of all", of: average() },
    { name: "ECG with 12 leads", note: "In the order of a printed ECG", of: leads() },
    {
      name: "Every channel as it is",
      note: "To change only some of them",
      of: everyChannel(channels),
    },
  ];
  return (
    <div className="px-4 pb-4">
      <p className="text-pretty text-ink-2">
        Choose what everybody in this project sees of each recording, and with which filters. Labels
        keep the names of the channels.
      </p>
      <h3 className="mt-5 mb-1 font-[620]">Begin with</h3>
      {!data && !error && <Spinner className="my-3" />}
      <ul className="-mx-2">
        {sets
          .filter((s) => s.of.length)
          .map(({ name, note, of }) => {
            const found = planned(of, channels).filter((p) => !p.problem).length;
            return (
              <li key={name}>
                <button
                  type="button"
                  onClick={() => onPick(of)}
                  className="w-full rounded-sm px-2 py-2 text-left hover:bg-hover"
                >
                  <span className="block font-[560]">{name}</span>
                  <span className="block text-caption text-ink-3">{note}</span>
                  <span
                    className={cn("num block text-caption", found ? "text-ink-2" : "text-ink-3")}
                  >
                    {found === of.length
                      ? `All ${plural(of.length, "channel")} are in this recording`
                      : `${found || "None"} of ${plural(of.length, "channel")} in this recording`}
                  </span>
                </button>
              </li>
            );
          })}
      </ul>
    </div>
  );
}

export const WHY = {
  missing: "Not in this recording",
  rates: "Its channels were measured at different rates, so one cannot be taken from the other",
};

function LaneRow({
  plan: { lane, found, problem },
  isOpen,
  onOpen,
  children,
}: {
  plan: Planned;
  isOpen: boolean;
  onOpen: () => void;
  children: React.ReactNode;
}) {
  const kind = lane.shows === "line" ? "" : SHOWS.find((s) => s.value === lane.shows)!.label;
  const about = [found, kind, filtersOf(lane)].filter(Boolean).join(" · ");
  return (
    <li className="border-b">
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={onOpen}
        className="flex min-h-11 w-full items-center gap-2 py-1.5 pr-3 pl-4 text-left hover:bg-hover"
      >
        <span className="min-w-0 flex-1">
          <span className={cn("block truncate font-[560]", problem && "text-ink-3")}>
            {lane.name}
          </span>
          {problem ? (
            <span className="flex items-center gap-1 text-caption text-warn">
              <TriangleAlert aria-hidden className="size-3 shrink-0" />
              {problem === "missing" ? WHY.missing : "Measured at different rates"}
            </span>
          ) : (
            about && <span className="num block truncate text-caption text-ink-3">{about}</span>
          )}
        </span>
        <ChevronDown
          aria-hidden
          className={cn("size-3.5 shrink-0 text-ink-3 transition-[rotate]", isOpen && "rotate-180")}
        />
      </button>
      {isOpen && <div className="px-4 pt-1 pb-3">{children}</div>}
    </li>
  );
}

const number = (text: string): number | null => {
  const value = Number(text.replace(",", "."));
  return text.trim() && Number.isFinite(value) ? value : null;
};
const written = ({ channel, minus = [] }: LaneSource): string =>
  [channel, ...(minus.length ? [`minus ${minus.join(", ")}`] : [])].join(" ");
const readSource = (line: string): LaneSource => {
  const [channel, rest] = line.split(/\s+(?:minus|−)\s+/);
  const minus =
    rest
      ?.split(",")
      .map((m) => m.trim())
      .filter(Boolean) ?? [];
  return { channel: channel!.trim(), minus };
};

/** A number that is used as soon as it is one, and stays as it was typed meanwhile. */
function NumberInput({
  value,
  onChange,
  label,
  placeholder,
  isRight = () => true,
}: {
  value: number | null | undefined;
  onChange: (value: number | null) => void;
  label: string;
  placeholder?: string;
  isRight?: (value: number) => boolean;
}) {
  const [typed, setTyped] = useState<string | null>(null);
  const now = typed === null ? null : number(typed);
  const isWrong = !!typed?.trim() && (now === null || !isRight(now));
  return (
    <Input
      size="sm"
      inputMode="decimal"
      aria-label={label}
      aria-invalid={isWrong}
      placeholder={placeholder}
      className="num min-w-0 flex-1 aria-invalid:border-bad"
      value={typed ?? (value == null ? "" : String(value))}
      onChange={(e) => {
        setTyped(e.target.value);
        const next = number(e.target.value);
        if (!e.target.value.trim()) onChange(null);
        else if (next !== null && isRight(next)) onChange(next);
      }}
      onBlur={() => setTyped(null)}
    />
  );
}

function LaneForm({
  plan,
  channels,
  taken,
  onChange,
}: {
  plan: Planned;
  channels: readonly Channel[];
  taken: ReadonlySet<string>;
  onChange: (lane: ProjectLane) => void;
}) {
  const { lane, parts } = plan;
  const classes = useClasses();
  const [name, setName] = useState(lane.name);
  const [also, setAlso] = useState<string | null>(null);
  const set = (part: Partial<ProjectLane>) => onChange({ ...lane, ...part });
  const sources = lane.sources ?? [];
  const isRate = lane.shows === "rate";
  const isBand = lane.shows === "power" || lane.shows === "spectrogram";
  const wrongName = !name.trim()
    ? "Give it a name"
    : taken.has(name.trim())
      ? "Another channel has this name"
      : null;

  // What this recording shows now is the first source that it has. It is the one that changes here.
  const nameOf = (i: number) => channels[parts[i]?.channel ?? -1]?.name;
  const mine = sources.findIndex(
    (s) => parts.length > 0 && planned([{ ...lane, sources: [s] }], channels)[0]!.problem === null,
  );
  const many = (sources[mine]?.minus?.length ?? 0) > 2;
  const choose = (channel: string, minus: string[]) => {
    const source = { channel, minus: [...new Set(minus)] };
    set({
      sources: mine < 0 ? [source, ...sources] : sources.map((s, i) => (i === mine ? source : s)),
    });
  };
  const options = channels.map((c) => ({ value: `=${c.name}`, label: c.name }));
  const minus = many ? [] : parts.slice(1).map((_, i) => nameOf(i + 1)!);
  const isRange = Array.isArray(lane.scale);
  return (
    <div className="space-y-4 text-small">
      <Field label="Name" error={wrongName}>
        <Input
          size="sm"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            const next = e.target.value.trim();
            if (next && !taken.has(next)) set({ name: next });
          }}
        />
      </Field>
      <Field label="Shows">
        <Select
          size="sm"
          value={lane.shows}
          onChange={(shows) => {
            const isSpectrum = shows === "power" || shows === "spectrogram";
            const source = { channel: channels[0]!.name, minus: [] };
            set({
              shows,
              band: isSpectrum ? (lane.band ?? (shows === "power" ? [0.5, 4] : [0.5, 30])) : null,
              sources: shows === "rate" ? [] : sources.length ? sources : [source],
              scale: shows === lane.shows ? lane.scale : null,
            });
          }}
          options={SHOWS as { value: NonNullable<ProjectLane["shows"]>; label: string }[]}
        />
      </Field>
      {isRate && (
        <Field label="Counts" hint="The moments that are labeled, such as heartbeats">
          <Select
            size="sm"
            value={lane.classes?.[0] ?? "all"}
            onChange={(id) => set({ classes: id === "all" ? [] : [id] })}
            options={[
              { value: "all", label: "All moments" },
              ...[...classes.values()]
                .filter((c) => c.moments)
                .map((c) => ({ value: c.id, label: c.name })),
            ]}
          />
        </Field>
      )}
      {!isRate && (
        <>
          <Field label="Measured by">
            <Select
              size="sm"
              value={nameOf(0) ? `=${nameOf(0)}` : null}
              onChange={(next) => choose(next.slice(1), many ? sources[mine]!.minus! : minus)}
              options={options}
            />
          </Field>
          <Field label="Minus" hint={many ? `The mean of ${parts.length - 1} channels` : undefined}>
            <div className="flex gap-2">
              <Select
                size="sm"
                className="min-w-0 flex-1"
                aria-label="Minus"
                value={many ? "all" : minus[0] ? `=${minus[0]}` : "none"}
                onChange={(next) => {
                  const channel = nameOf(0) ?? channels[0]!.name;
                  if (next === "none") choose(channel, []);
                  else if (next === "all") choose(channel, sameKind(channels, channel));
                  else choose(channel, [next.slice(1), ...minus.slice(1)]);
                }}
                options={[
                  { value: "none", label: "Nothing" },
                  ...(many || sameKind(channels, nameOf(0) ?? "").length > 2
                    ? [{ value: "all", label: "The mean of all like it" }]
                    : []),
                  ...options,
                ]}
              />
              {minus[0] && (
                <Select
                  size="sm"
                  className="min-w-0 flex-1"
                  aria-label="Or minus the mean of it and"
                  value={minus[1] ? `=${minus[1]}` : "none"}
                  onChange={(next) =>
                    choose(nameOf(0)!, [minus[0]!, ...(next === "none" ? [] : [next.slice(1)])])
                  }
                  options={[{ value: "none", label: "and nothing else" }, ...options]}
                />
              )}
            </div>
          </Field>
          <Field
            label="Names in other recordings"
            hint="One in each line, such as F4-M1 or F4 minus M1. The first that a recording has is shown."
          >
            <Textarea
              rows={2}
              className="text-small"
              value={also ?? sources.map(written).join("\n")}
              onChange={(e) => {
                setAlso(e.target.value);
                const lines = e.target.value.split("\n").filter((l) => l.trim());
                if (lines.length) set({ sources: lines.map(readSource) });
              }}
              onBlur={() => setAlso(null)}
            />
          </Field>
          <fieldset>
            <legend className="mb-1.5 font-[560]">Filters, in Hz</legend>
            <div className="flex items-center gap-2">
              <NumberInput
                label="Take out what is slower than, in Hz"
                placeholder="From"
                value={lane.high_pass}
                isRight={(v) => v > 0 && v < (lane.low_pass ?? Number.POSITIVE_INFINITY)}
                onChange={(high_pass) => set({ high_pass })}
              />
              to
              <NumberInput
                label="Take out what is faster than, in Hz"
                placeholder="To"
                value={lane.low_pass}
                isRight={(v) => v > (lane.high_pass ?? 0)}
                onChange={(low_pass) => set({ low_pass })}
              />
              <Select
                size="sm"
                className="w-30 shrink-0"
                aria-label="Hum of the mains"
                value={lane.notch ? String(lane.notch) : "none"}
                onChange={(next) =>
                  set({ notch: next === "none" ? null : (Number(next) as 50 | 60) })
                }
                options={[
                  { value: "none", label: "Keep hum" },
                  { value: "50", label: "No 50 Hz" },
                  { value: "60", label: "No 60 Hz" },
                ]}
              />
            </div>
          </fieldset>
        </>
      )}
      {isBand && (
        <fieldset>
          <legend className="mb-1.5 font-[560]">Frequencies, in Hz</legend>
          <div className="flex items-center gap-2">
            <NumberInput
              label="From, in Hz"
              value={lane.band?.[0]}
              isRight={(v) => v >= 0 && v < lane.band![1]}
              onChange={(v) => v !== null && set({ band: [v, lane.band![1]] })}
            />
            to
            <NumberInput
              label="To, in Hz"
              value={lane.band?.[1]}
              isRight={(v) => v > lane.band![0]}
              onChange={(v) => v !== null && set({ band: [lane.band![0], v] })}
            />
          </div>
          {lane.shows === "power" && (
            <div className="mt-2 flex flex-wrap gap-x-3">
              {BANDS.map(([title, band]) => (
                <TextButton
                  key={title}
                  className="pointer-coarse:py-2.5"
                  onClick={() => set({ band })}
                >
                  {title}
                </TextButton>
              ))}
            </div>
          )}
        </fieldset>
      )}
      {lane.shows !== "spectrogram" && (
        <fieldset className="space-y-2">
          <legend className="mb-1.5 font-[560]">Scale</legend>
          <Segmented
            aria-label="Scale"
            value={lane.scale == null ? "auto" : isRange ? "range" : "around"}
            onChange={(next) =>
              set({
                scale: next === "auto" ? null : next === "range" ? [0, 100] : usual(plan.unit),
                unit: lane.unit ?? plan.unit,
              })
            }
            options={[
              { value: "auto", label: "Fits" },
              { value: "around", label: "Around zero" },
              { value: "range", label: "From and to" },
            ]}
          />
          {typeof lane.scale === "number" && (
            <div className="flex items-center gap-2">
              <NumberInput
                label="Between the two thin lines"
                value={lane.scale}
                isRight={(v) => v > 0}
                onChange={(v) => v !== null && set({ scale: v })}
              />
              <span className="shrink-0 text-ink-3">{plan.unit} between two thin lines</span>
            </div>
          )}
          {isRange && (
            <div className="flex items-center gap-2">
              {([0, 1] as const).map((end) => (
                <NumberInput
                  key={end}
                  label={end ? "At the upper edge" : "At the lower edge"}
                  value={(lane.scale as number[])[end]}
                  isRight={(v) =>
                    end ? v > (lane.scale as number[])[0]! : v < (lane.scale as number[])[1]!
                  }
                  onChange={(v) => {
                    if (v === null) return;
                    const [low, high] = lane.scale as [number, number];
                    set({ scale: end ? [low, v] : [v, high] });
                  }}
                />
              ))}
              <span className="shrink-0 text-ink-3">{plan.unit}</span>
            </div>
          )}
        </fieldset>
      )}
      <div className="flex items-end gap-4">
        <fieldset>
          <legend className="mb-1.5 font-[560]">Height</legend>
          <Segmented
            aria-label="Height"
            value={(lane.size ?? 1) < 1 ? "low" : (lane.size ?? 1) > 1 ? "high" : "usual"}
            onChange={(next) => set({ size: { low: 0.7, usual: 1, high: 1.6 }[next] })}
            options={[
              { value: "low", label: "Low" },
              { value: "usual", label: "Usual" },
              { value: "high", label: "High" },
            ]}
          />
        </fieldset>
        {lane.shows !== "spectrogram" && (
          <fieldset>
            <legend className="mb-1.5 font-[560]">Color</legend>
            <span className="flex h-8 items-center gap-2 pointer-coarse:h-11">
              <input
                type="color"
                aria-label="Color of the line"
                value={lane.color ?? "#64748B"}
                onChange={(e) => set({ color: e.target.value.toUpperCase() })}
                className="size-7 cursor-pointer rounded-xs bg-transparent pointer-coarse:size-11"
              />
              {lane.color && <TextButton onClick={() => set({ color: null })}>As usual</TextButton>}
            </span>
          </fieldset>
        )}
      </div>
    </div>
  );
}

/** Around zero, what a signal in this unit mostly needs. */
const usual = (unit: string | null): number => (unit === "mV" ? 1 : unit === "µV" ? 75 : 1);

/** The channels that were measured like one: with its unit and at its rate. */
const sameKind = (channels: readonly Channel[], name: string): string[] => {
  const one = channels.find((c) => c.name === name);
  return channels.flatMap((c) =>
    one && c.unit === one.unit && c.clock === one.clock ? [c.name] : [],
  );
};
