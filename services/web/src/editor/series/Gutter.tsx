/** Beside each channel: its name, its unit, the value under the pointer, and how it is shown. */
import { ChevronDown, Ellipsis } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { Button, Dialog, Field, Input, Menu } from "@/ui";
import { reading } from "./axis";
import type { Copy } from "./copy";
import type { Extent } from "./layout";
import type { Plot } from "./plot";
import { usePlot, usePlotState } from "./usePlot";

const REST = 120; // ms the pointer rests before the exact value is fetched

export function Gutter({ tops, small }: { tops: number[]; small: boolean }) {
  const plot = usePlot();
  const copy = usePlotState((s) => s.copy);
  const lanes = usePlotState((s) => s.lanes);
  const host = useRef<HTMLDivElement>(null);
  const [typing, setTyping] = useState<number | null>(null);
  useValues(plot, host);
  if (!copy) return null;
  return (
    <div ref={host} className="relative" style={{ height: tops.at(-1) }}>
      {lanes.map((lane, i) => {
        const [top, bottom] = [tops[i], tops[i + 1]];
        if (top === undefined || bottom === undefined) return null;
        const names = lane.channels.map((c) => copy.channels[c]!.name).join(", ");
        const lines = lane.channels.map((c, n) => (
          <Line
            key={c}
            copy={copy}
            channel={c}
            trace={lane.channels.length > 1 ? n : null}
            above={n ? copy.channels[lane.channels[0]!]!.name : undefined}
            isRoomy={!small && bottom - top > 40 * lane.channels.length}
          />
        ));
        return small ? (
          <div
            key={lane.channels[0]}
            data-lane={i}
            className="pointer-events-none absolute left-0 flex max-w-[82%] items-start pt-1"
            style={{ top }}
          >
            <LaneMenu at={i} names={names} small onType={() => setTyping(i)}>
              <button
                type="button"
                aria-label={`Show ${names} differently`}
                className="-mt-3 pointer-events-auto grid h-11 w-8 shrink-0 place-items-center text-ink-3"
              >
                <ChevronDown aria-hidden className="size-3.5" />
              </button>
            </LaneMenu>
            <span className="-ml-2 min-w-0 rounded-xs bg-surface/75 px-1">{lines}</span>
          </div>
        ) : (
          <div
            key={lane.channels[0]}
            data-gutter
            data-lane={i}
            className="group absolute left-0 flex w-(--gutter) items-center border-line border-b pr-1 pl-4"
            style={{ top, height: bottom - top }}
          >
            <span className="min-w-0 flex-1">{lines}</span>
            <LaneMenu at={i} names={names} small={small} onType={() => setTyping(i)} />
          </div>
        );
      })}
      {typing !== null && <TypedScale at={typing} onClose={() => setTyping(null)} />}
    </div>
  );
}

function Line({
  copy,
  channel,
  trace,
  above,
  isRoomy,
}: {
  copy: Copy;
  channel: number;
  trace: number | null;
  /** The first name here. Below it, "gripper commanded" is only "commanded". */
  above?: string;
  isRoomy: boolean;
}) {
  const { name, unit, found, filters, picture } = copy.channels[channel]!;
  const short = above && name.startsWith(`${above} `) ? name.slice(above.length + 1) : name;
  const value = !picture && (
    <span
      data-value={channel}
      translate="no"
      className="num ml-auto shrink-0 text-ink-2 text-micro"
    />
  );
  const hasTwo = !!found && isRoomy;
  const line = (
    <span className="flex min-w-0 items-baseline gap-1.5 text-caption leading-[1.05rem]">
      {trace !== null && (
        <span
          aria-hidden
          className="h-0.75 w-2.5 shrink-0 self-center rounded-full"
          style={{ background: `var(--trace-${(trace % 5) + 1})` }}
        />
      )}
      <span
        className="min-w-0 truncate font-[560] text-ink"
        title={[name, found, filters].filter(Boolean).join(", ")}
      >
        {short}
      </span>
      {unit && <span className="shrink-0 text-ink-3 text-micro">{unit}</span>}
      {!hasTwo && value}
    </span>
  );
  if (!hasTwo) return line;
  return (
    <>
      {line}
      <span className="flex min-w-0 items-baseline gap-1.5 text-micro leading-3.5">
        <span className="truncate text-ink-3">{found}</span>
        {value}
      </span>
    </>
  );
}

/** Writes the values at the pointer, or at the cursor, directly: React has nothing to do for them. */
function useValues(plot: Plot, host: React.RefObject<HTMLDivElement | null>): void {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last = Number.NaN;
    const forget = plot.onFrame(() => {
      const { copy } = plot;
      if (!copy || !host.current) return;
      const at = plot.pointer ?? plot.now;
      if (at !== last) {
        last = at;
        clearTimeout(timer);
        timer = setTimeout(() => {
          for (const clock of copy.clocks) {
            const [a, b] = copy.range(clock, 0, at, at);
            if (!copy.there(clock, 0, a, b + 1)) copy.load(clock, 0, a, b + 1).catch(() => {});
          }
        }, REST);
      }
      for (const place of host.current.querySelectorAll<HTMLElement>("[data-value]")) {
        const value = copy.valueAt(Number(place.dataset.value), at);
        const [low, high] = value ?? [Number.NaN, Number.NaN];
        const text =
          low === high ? reading(low) : value ? `${reading(low)} to ${reading(high)}` : "";
        const shown = Number.isNaN(low) ? "–" : text;
        if (place.textContent !== shown) place.textContent = shown;
      }
    });
    return () => {
      clearTimeout(timer);
      forget();
    };
  }, [plot, host]);
}

function LaneMenu({
  at,
  names,
  small,
  onType,
  children,
}: {
  at: number;
  names: string;
  small: boolean;
  onType: () => void;
  children?: React.ReactElement;
}) {
  const plot = usePlot();
  const lanes = usePlotState((s) => s.lanes);
  const lane = lanes[at];
  if (!lane) return null;
  const isFixed = !!plot.copy!.channels[lane.channels[0]!]!.fixed;
  return (
    <Menu
      align="start"
      trigger={
        children ?? (
          <button
            type="button"
            aria-label={`Show ${names} differently`}
            className={cn(
              "grid size-6 shrink-0 place-items-center rounded-xs text-ink-3 hover:bg-hover hover:text-ink",
              !small &&
                "opacity-0 focus-visible:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100",
            )}
          >
            <Ellipsis aria-hidden className="size-4" />
          </button>
        )
      }
      items={[
        { label: "Higher", keys: "e", onSelect: () => plot.change(at, { do: "size", by: 1 }) },
        {
          label: "Lower",
          keys: "shift+e",
          onSelect: () => plot.change(at, { do: "size", by: -1 }),
        },
        "line",
        {
          label: isFixed ? "At the scale of the project" : "Fit to all of it",
          checked: lane.extent === "all",
          onSelect: () => plot.change(at, { do: "extent", extent: "all" }),
        },
        {
          label: "Fit to what is in view",
          checked: lane.extent === "view",
          onSelect: () => plot.change(at, { do: "extent", extent: "view" }),
        },
        { label: "Type the scale…", checked: Array.isArray(lane.extent), onSelect: onType },
        "line",
        {
          label: "Move up",
          keys: "shift+arrowup",
          disabled: !at,
          onSelect: () => plot.change(at, { do: "move", by: -1 }),
        },
        {
          label: "Move down",
          keys: "shift+arrowdown",
          disabled: at === lanes.length - 1,
          onSelect: () => plot.change(at, { do: "move", by: 1 }),
        },
        lane.channels.length > 1
          ? {
              label: "One below the other",
              keys: "shift+o",
              onSelect: () => plot.change(at, { do: "part" }),
            }
          : {
              label: "Lay over the one above",
              keys: "shift+o",
              disabled: !at,
              onSelect: () => plot.change(at, { do: "join" }),
            },
        "line",
        {
          label: "Hide",
          keys: "shift+h",
          disabled: lanes.length === 1,
          onSelect: () => plot.change(at, { do: "hide" }),
        },
      ]}
    />
  );
}

/** The values at the lower and the upper edge of a channel, typed in. */
function TypedScale({ at, onClose }: { at: number; onClose: () => void }) {
  const plot = usePlot();
  const lane = plot.state.lanes[at]!;
  const { name, unit, low, high } = plot.copy!.channels[lane.channels[0]!]!;
  const now: Extent = Array.isArray(lane.extent) ? lane.extent : [low, high];
  const [ends, setEnds] = useState(now.map((v) => String(Number(v.toPrecision(6)))));
  const values = ends.map((e) => Number(e.replace(",", "."))) as [number, number];
  const isWrong = ends.some((e) => !e.trim()) || !(values[1] > values[0]);
  const field = (i: 0 | 1, label: string) => (
    <Field label={unit ? `${label}, ${unit}` : label} className="flex-1">
      <Input
        value={ends[i]}
        inputMode="decimal"
        autoFocus={i === 0}
        onChange={(e) => setEnds(ends.map((old, k) => (k === i ? e.target.value : old)))}
      />
    </Field>
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Scale of ${name}`}
      onSubmit={() => {
        if (isWrong) return;
        plot.change(at, { do: "extent", extent: values });
        onClose();
      }}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={isWrong}>
            Use it
          </Button>
        </>
      }
    >
      <div className="flex gap-3">
        {field(0, "From")}
        {field(1, "To")}
      </div>
    </Dialog>
  );
}
