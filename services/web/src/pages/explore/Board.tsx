/** The map with what lies directly on it: what the colors mean, the tools, and the item in sight. */
import { Ear, Lasso, Maximize, Minus, MousePointer2, Palette, Plus } from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useMemo, useState } from "react";
import { cn } from "@/lib/cn";
import { DOCKED, UPRIGHT, useMedia } from "@/lib/media";
import { useShortcuts } from "@/lib/shortcuts";
import { and, andNot, type Bits, bitsOf, countBits, or } from "@/map/bits";
import type { How, Tool } from "@/map/gestures";
import { MapCanvas } from "@/map/MapCanvas";
import type { MapMark, Spot } from "@/map/stage";
import { ISLAND } from "@/shell/bar";
import { Dialog, IconButton, Segmented, Tooltip } from "@/ui";
import { hasWords, useLooks } from "./data";
import { Glance } from "./Glance";
import { useHearing } from "./hearing";
import { Legend } from "./Legend";
import { namesOf } from "./slices";
import type { MapState } from "./state";
import { Ways } from "./WaySwitch";

const NO_MARKS: MapMark[] = [];
/** What the next outline does while something is chosen, and the key to hold for it instead. */
const OUTLINES: { value: How; name: string; about: string; keys?: string }[] = [
  { value: "new", name: "New", about: "Choose something else instead" },
  { value: "add", name: "Add", about: "Add to what is chosen, or hold", keys: "shift" },
  { value: "remove", name: "Take out", about: "Take out of what is chosen, or hold", keys: "alt" },
];

export function Board({
  map,
  frame,
  avoid,
  marks = NO_MARKS,
  onMark,
  source,
  listed,
  finding,
}: {
  map: MapState;
  /** The element that the map fills. */
  frame: RefObject<HTMLElement | null>;
  /** Where panels lie over it, see usePanels. */
  avoid: DOMRect[];
  marks?: MapMark[];
  onMark?: (id: string) => void;
  /** Chooses the dataset, where there are several. It stands above the colors. */
  source?: ReactNode;
  /** The layer whose values stand in the panel beside the map. */
  listed?: string;
  /** The search and the filters, which are tools of the map where the bar has no room for them. */
  finding?: ReactNode;
}) {
  const isDocked = useMedia(DOCKED);
  const isBeside = !useMedia(UPRIGHT) && isDocked;
  const [tool, setTool] = useState<Tool>("move");
  const [way, setWay] = useState<How>("new");
  const [seen, setSeen] = useState<({ n: number } & Spot) | null>(null);
  const [asking, setAsking] = useState(false);
  const { items, area, setArea, setOpen, shown, search, layer, alike } = map;
  const hasArea = !!area;
  useEffect(() => {
    if (hasArea) return;
    setTool("move"); // done with it, so the numbers can be clicked again
    setWay("new");
  }, [hasArea]);

  const looks = useLooks(items);
  const names = useMemo(
    () => namesOf(map.made.regions, map.points.regionOf, shown),
    [map.made, map.points, shown],
  );

  // What is open in the panel is marked on the map like what somebody drew around.
  const selected = useMemo(
    () => (map.open === null ? area : bitsOf(map.points.count, [map.open])),
    [area, map.open, map.points],
  );

  const draw = (bits: Bits, held: How) => {
    const how = held === "new" ? way : held;
    const next =
      how === "new" || !area ? bits : how === "add" ? or(area, bits) : andNot(area, bits);
    const found = and(next, shown);
    if (how === "remove" && !area) return;
    setArea(countBits(found) ? found : null);
    setOpen(null);
    if (isDocked) setTool("move"); // the next thing a thumb does is look at what was chosen
  };
  const hearing = useHearing(map, seen?.n ?? null);
  useShortcuts([
    ...(hearing ? [{ keys: "h", label: hearing.label, group: "Map", run: hearing.toggle }] : []),
    { keys: "v", label: "Move the map", group: "Map", run: () => setTool("move") },
    { keys: "l", label: "Draw around items", group: "Map", run: () => setTool("draw") },
  ]);
  // The map itself looks at these keys when an outline is complete.
  useShortcuts(
    OUTLINES.flatMap(({ name, keys }) =>
      keys
        ? {
            keys,
            label: `${name} while drawing, as long as it is held`,
            group: "Map",
            when: () => false,
            run() {},
          }
        : [],
    ),
    hasArea,
  );

  /** The next outline can add to what is chosen, or take out of it. */
  const isAdding = hasArea && tool === "draw";

  const has = !!layer || !!search;
  return (
    <>
      <MapCanvas
        ref={map.map}
        // Only a map that is long in coming says so.
        className={cn(
          "absolute inset-0 transition-opacity",
          alike.isComing && "opacity-60 delay-400",
        )}
        points={map.points}
        codes={map.codes}
        palette={map.palette}
        shown={shown}
        bright={map.bright}
        marked={search ? null : map.differ}
        selected={selected}
        names={names}
        marks={marks}
        onMark={onMark}
        avoid={avoid}
        looks={looks}
        cards={hasWords(map.scope)}
        onNeedPictures={items.need}
        tool={tool}
        onHover={(n, spot) => {
          setSeen(n === null ? null : { n, ...spot });
          if (n !== null) items.need([n]);
        }}
        onPick={(n) => {
          if (n !== null) items.need([n]);
          setOpen(n);
        }}
        onDraw={draw}
      />
      {seen && !isDocked && <Glance map={map} n={seen.n} at={seen} frame={frame} />}

      {has && (
        <aside
          data-panel
          aria-label="Colors"
          className={cn(
            ISLAND,
            "absolute top-29 right-3 z-10 flex max-h-[calc(100%-13rem)] w-58 flex-col overflow-hidden max-md:hidden lg:top-18",
          )}
        >
          {(alike.ways.length > 1 || source) && (
            <div className="border-b">
              {!isDocked && (
                <Ways
                  alike={alike}
                  kind={map.scope.modality}
                  className={cn("m-1.5 flex", alike.ways.length > 3 && "[&>button]:px-1")}
                />
              )}
              {source}
            </div>
          )}
          <Legend map={map} listed={listed} />
        </aside>
      )}

      <div
        data-panel
        role="toolbar"
        aria-label="Map"
        className={cn(
          ISLAND,
          "absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 gap-0.5 p-1.5 md:bottom-4",
          isBeside && "left-[calc(50%+11rem)]", // in the middle of what the panel leaves
        )}
      >
        {/* On a phone the colors are in a dialog, and this stands directly on the map. */}
        {isDocked && alike.ways.length > 1 && !isAdding && (
          <div
            data-panel
            className={cn(ISLAND, "absolute bottom-full left-1/2 mb-2 -translate-x-1/2 p-1")}
          >
            <Ways alike={alike} kind={map.scope.modality} />
          </div>
        )}
        {finding}
        <IconButton
          icon={MousePointer2}
          label="Move the map"
          keys="v"
          size="md"
          className="max-md:hidden"
          pressed={tool === "move"}
          onClick={() => setTool("move")}
        />
        <IconButton
          icon={Lasso}
          label="Draw around items"
          keys="l"
          size="md"
          pressed={tool === "draw"}
          onClick={() => setTool(tool === "draw" ? "move" : "draw")}
        />
        <span aria-hidden className="mx-1 h-5 w-px self-center bg-line-2 max-md:hidden" />
        <IconButton
          icon={Minus}
          label="Zoom out"
          keys="-"
          size="md"
          className="max-md:hidden"
          onClick={() => map.map.current?.zoom(1 / 1.6)}
        />
        <IconButton
          icon={Plus}
          label="Zoom in"
          keys="+"
          size="md"
          className="max-md:hidden"
          onClick={() => map.map.current?.zoom(1.6)}
        />
        <IconButton
          icon={Maximize}
          label="Show the whole map"
          keys="0"
          size="md"
          onClick={() => map.map.current?.fit()}
        />
        {hearing && (
          <IconButton
            icon={Ear}
            label={hearing.label}
            keys="h"
            size="md"
            pressed={hearing.hears}
            onClick={hearing.toggle}
          />
        )}
        {has && (
          <IconButton
            icon={Palette}
            label="Colors"
            size="md"
            className="md:hidden"
            onClick={() => setAsking(true)}
          />
        )}
        {isAdding && (
          <div
            data-panel
            className={cn(
              ISLAND,
              "absolute flex h-full animate-fade items-center p-1.5 max-md:right-0 max-md:bottom-full max-md:mb-2 md:top-0 md:left-full md:ml-2",
            )}
          >
            <Segmented
              aria-label="What an outline does"
              value={way}
              onChange={setWay}
              options={OUTLINES.map(({ value, name, about, keys }) => ({
                value,
                label: (
                  <Tooltip content={about} keys={keys} side="top">
                    <span>{name}</span>
                  </Tooltip>
                ),
              }))}
            />
          </div>
        )}
      </div>
      <Dialog open={asking} onOpenChange={setAsking} title="Colors">
        <div className="-mx-4 pb-4">
          {source}
          <Legend map={map} isWhole />
        </div>
      </Dialog>
    </>
  );
}
