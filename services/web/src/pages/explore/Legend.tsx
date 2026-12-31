/** What the colors of a map mean, and how much of each there is. A color singles out its items. */
import { ChevronDown } from "lucide-react";
import { useMemo, useState } from "react";
import { cn } from "@/lib/cn";
import { count, percent, these } from "@/lib/format";
import { useIsDark } from "@/lib/theme";
import { countBits } from "@/map/bits";
import { Button, Menu, type MenuEntry, OptionList, Popover, Swatch } from "@/ui";
import { amountColor, colorOf } from "./colors";
import { countValues, withValues } from "./slices";
import type { MapState } from "./state";

const MANY = 14; // layers that still fit into a menu
const ROWS = 8; // values that show at first, so that the map keeps its room

export function Legend({
  map,
  listed,
  isWhole,
}: {
  map: MapState;
  /** The layer whose values stand somewhere else already. */
  listed?: string;
  isWhole?: boolean;
}) {
  const isDark = useIsDark();
  const { layer, layers } = map;
  if (!map.search && layer && layer.by === listed) {
    return <By layers={layers} by={layer.by} name={nameOf(layer, layers)} onChange={map.setBy} />;
  }
  if (!map.search) return <Values key={layer?.by} map={map} isWhole={isWhole} />;
  return (
    <>
      <p className="flex h-11 items-center px-3.5 text-ink-3 text-small">How well it fits</p>
      <Scale from="Least" to="Best" power={2.6} dark={isDark} />
    </>
  );
}

function Values({ map, isWhole }: { map: MapState; isWhole?: boolean }) {
  const { layer, layers, shown, picked, setPicked, setArea, setGroup } = map;
  const [asked, setAsked] = useState(false);
  const isDark = useIsDark();
  const counts = useMemo(() => (layer ? countValues(layer, shown) : []), [layer, shown]);
  if (!layer) return null;
  const pick = (code: number, adds: boolean) => {
    const next = new Set(adds ? picked : []);
    if (picked.has(code) && (adds || picked.size === 1)) next.delete(code);
    else next.add(code);
    setPicked(next);
  };
  // As on the map, what the filter leaves nothing of has no name here.
  const all = layer.values
    .map((value, i) => ({ value, i, n: counts[i]! }))
    .filter(({ i, n }) => n || picked.has(i));
  const isLong = all.length > ROWS + 2;
  const rows = isLong && !isWhole && !asked ? all.slice(0, ROWS) : all;
  const singled = picked.size ? countBits(withValues(layer, picked, shown)) : 0;
  return (
    <>
      <By layers={layers} by={layer.by} name={nameOf(layer, layers)} onChange={map.setBy} />
      {layer.values.length ? (
        <ul className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5">
          {rows.map(({ value, i, n }) => {
            const differ = value.differ ?? 0;
            return (
              <li key={value.value ?? "other"}>
                <button
                  type="button"
                  aria-pressed={picked.has(i)}
                  onClick={(e) => pick(i, e.shiftKey || e.metaKey || e.ctrlKey)}
                  className={cn(
                    "group flex h-7.5 w-full items-center gap-2 rounded-sm -outline-offset-2 px-2 text-left text-small transition-[background-color,opacity] hover:bg-hover pointer-coarse:h-11",
                    picked.has(i) && "bg-pressed",
                    (picked.size > 0 && !picked.has(i)) || !n ? "opacity-50" : "",
                  )}
                >
                  <Swatch color={colorOf(layer, i, isDark)} className="rounded-full" />
                  <span className="min-w-0 flex-1 truncate">{value.name}</span>
                  {differ > 0 && (
                    <span
                      title={`People gave different answers about ${count(differ)} of them`}
                      className="num inline-flex items-center gap-1 text-caption text-need-ink"
                    >
                      <span aria-hidden className="size-1.5 rounded-full bg-need" />
                      {count(differ)}
                    </span>
                  )}
                  <span className="num min-w-7 text-right text-caption text-ink-3">{count(n)}</span>
                </button>
              </li>
            );
          })}
          {isLong && !isWhole && (
            <li>
              <button
                type="button"
                aria-expanded={asked}
                onClick={() => setAsked(!asked)}
                className="h-7.5 w-full rounded-sm px-2 text-left text-ink-3 text-small hover:bg-hover hover:text-ink pointer-coarse:h-11"
              >
                {asked ? "Show fewer" : `${count(all.length - ROWS)} more`}
              </button>
            </li>
          )}
        </ul>
      ) : (
        <Scale
          from={layer.by === "oddness" ? "Like others" : amountIn(layer.by, layer.low)}
          to={layer.by === "oddness" ? "Like nothing else" : amountIn(layer.by, layer.high)}
          dark={isDark}
        />
      )}
      {singled > 0 && (
        <div className="p-1.5 pt-0">
          <Button
            size="sm"
            className="w-full"
            onClick={() => {
              setGroup(null);
              setArea(withValues(layer, picked, shown));
              setPicked(new Set());
            }}
          >
            Choose {these(singled)}
          </Button>
        </div>
      )}
    </>
  );
}

/** The only question of a project needs no title: its answers say what it asks. */
export const nameOf = (layer: { by: string; name: string }, layers: MapState["layers"]): string =>
  layer.by.startsWith("answer:") && layers.filter((l) => l.by.startsWith("answer:")).length === 1
    ? "Answer"
    : layer.name;

/** One of several things to choose, with its name in the line that opens the list. */
export function By({
  label = "Color by",
  small = false,
  layers,
  by,
  name,
  onChange,
}: {
  label?: string;
  /** As a button of its own, not as the first line of a panel. */
  small?: boolean;
  layers: { by: string; name: string; group: string }[];
  by: string;
  name: string;
  onChange: (by: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = (
    <button
      type="button"
      className={cn(
        "flex shrink-0 items-center gap-2 text-small hover:bg-hover",
        small
          ? "h-8.5 max-w-64 rounded-sm px-2.5 pointer-coarse:h-10"
          : "h-11 w-full px-3.5 pointer-coarse:h-12",
      )}
    >
      <span className="shrink-0 text-ink-3">{label}</span>
      <span className="min-w-0 flex-1 truncate text-right font-[600]">{name}</span>
      <ChevronDown className="size-4 shrink-0 text-ink-3" aria-hidden />
    </button>
  );
  if (layers.length > MANY) {
    return (
      <Popover
        open={open}
        onOpenChange={setOpen}
        align="end"
        className="w-72 p-0"
        trigger={trigger}
      >
        <OptionList
          className="max-h-96"
          placeholder={label}
          chosen={new Set([by])}
          options={layers.map((l) => ({ value: l.by, text: l.name, note: l.group }))}
          onPick={(by) => {
            onChange(by);
            setOpen(false);
          }}
        />
      </Popover>
    );
  }
  const items: MenuEntry[] = layers.flatMap((l, i) => [
    l.group !== layers[i - 1]?.group && ({ heading: l.group } as const),
    { label: l.name, checked: l.by === by, onSelect: () => onChange(l.by) },
  ]);
  return <Menu align="end" trigger={trigger} items={items} />;
}

const STEPS = 12;

/** Amounts from low to high. */
function Scale({
  from,
  to,
  power = 1,
  dark,
}: {
  from: string;
  to: string;
  /** How steeply the color rises, as glow does. */
  power?: number;
  dark: boolean;
}) {
  const stops = Array.from({ length: STEPS + 1 }, (_, i) =>
    amountColor((i / STEPS) ** power, dark),
  );
  return (
    <div className="px-3.5 pt-1 pb-3.5">
      <span
        aria-hidden
        className="block h-2.5 rounded-full"
        style={{ background: `linear-gradient(to right, ${stops.join(",")})` }}
      />
      <p className="num mt-1.5 flex justify-between text-caption text-ink-3">
        <span>{from}</span>
        <span>{to}</span>
      </p>
    </div>
  );
}

/** An amount as its layer means it. */
function amountIn(by: string, n: number | null): string {
  if (n === null) return "";
  if (by.startsWith("sure:") || by === "agreement") return percent(n);
  return n.toLocaleString("en-US", { maximumSignificantDigits: 3 });
}
