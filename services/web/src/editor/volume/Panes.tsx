/** What stands on each of the scans of a patient, and how they are laid out. */
import { Columns2, Crosshair, Layers2, Square } from "lucide-react";
import { type ReactNode, useEffect } from "react";
import { useStore } from "zustand";
import { cn } from "@/lib/cn";
import { percent } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, IconButton, Kbd, Menu, Segmented, Slider } from "@/ui";
import type { Board } from "../canvas/board";
import type { ScanPlayer } from "../pointcloud/playing";
import { type Beside, type Layout, MOST, Other, type Series } from "./beside";
import { RangeBar, Readout, SliceNumber, Values, WindowMenu } from "./Controls";
import { useViewer } from "./context";
import { Letters, PlaneView } from "./PlaneView";
import type { Viewer } from "./viewer";

interface Parts {
  beside: Beside;
  board: Board;
  player: ScanPlayer<true>;
  at: () => number;
}

/** What is open of it, with its name. */
const opened = (series: readonly Series[]) =>
  series.flatMap(({ name, viewer }) => (viewer ? [{ name, viewer }] : []));

const LAYOUTS: { value: Layout; icon: typeof Square; title: string }[] = [
  { value: "beside", icon: Columns2, title: "Beside each other" },
  { value: "over", icon: Layers2, title: "Over each other" },
  { value: "one", icon: Square, title: "One alone" },
];

/** How the scans are laid out, for the bar. */
export function Layouts({ beside }: { beside: Beside }) {
  const layout = useStore(beside.store, (s) => s.layout);
  return (
    <Segmented
      aria-label="How the scans of the patient are shown"
      value={layout}
      onChange={(layout) => beside.set({ layout, ...(layout === "one" && { chosen: 0 }) })}
      options={LAYOUTS.map(({ value, icon: Icon, title }) => ({
        value,
        title: `${title} (G goes to the next)`,
        label: (
          <>
            <Icon aria-hidden />
            <span className="sr-only">{title}</span>
          </>
        ),
      }))}
    />
  );
}

export function BesideKeys({ beside }: { beside: Beside }) {
  const count = useStore(beside.store, (s) => s.series.length);
  useShortcuts([
    {
      keys: "g",
      label: "Scans beside each other, over each other, or one alone",
      group: "View",
      run: () => beside.nextLayout(),
    },
    {
      keys: "z",
      label: "Make the scan under the pointer large, and back",
      group: "View",
      run: () => beside.enlarge(),
    },
    {
      keys: "j",
      label: "The scans show the same place now, or find it again",
      group: "View",
      run: () => beside.link(),
    },
    ...Array.from({ length: Math.min(9, count) }, (_, i) => ({
      keys: `alt+${i + 1}`,
      label: i ? undefined : "Show the first, second or another scan alone",
      group: "View",
      run: () => beside.set({ layout: "one", chosen: i }),
    })),
  ]);
  return null;
}

/** Everything that stands on the scans. The pictures themselves are on the canvas below. */
export function Panes(parts: Parts & { small: boolean; days?: number; children?: ReactNode }) {
  const { beside, board, player, at, small, days } = parts;
  const { layout, series, panes, columns, over, chosen } = useStore(beside.store);
  const { home } = beside;
  const hasPlanes = useViewer(home, (s) => s.hasPlanes) && home.screen.hasPlanes;
  if (layout === "beside") {
    return (
      <div
        className="pointer-events-none absolute inset-0 grid gap-0.5"
        style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gridAutoRows: "1fr" }}
      >
        {panes.map((i, pane) => (
          <div key={i} className="@container relative min-h-0 outline outline-white/14">
            <Sides viewer={home} top="top-10 @md:top-1.5" />
            <Head {...parts} i={i} pane={pane} isOver={pane === over} />
            {i === 0 ? (
              <Readout viewer={home} board={board} player={player} isPane>
                {pane === over && <RangeBar viewer={home} board={board} at={at} isPane />}
              </Readout>
            ) : (
              <Foot {...parts} series={series[i]!} isOver={pane === over} />
            )}
            <State {...parts} i={i} />
          </div>
        ))}
        {/* The place that is left over shows the labeled scan from another side. */}
        {panes.length === 3 && columns === 2 && hasPlanes && (
          <PlaneView viewer={home} player={player} name="rows" className="pointer-events-auto" />
        )}
      </div>
    );
  }
  const shown = series[chosen]!;
  const viewer = shown.viewer ?? home;
  const { length } = series;
  return (
    <div className="@container pointer-events-none absolute inset-0">
      <Sides viewer={home} top={small ? "top-16" : "top-11"} />
      <div
        className={cn(
          "absolute inset-x-0 top-0 z-10 flex items-start gap-3 p-1.5",
          small ? "flex-col" : "justify-center",
        )}
      >
        <Strip {...{ beside, series, chosen, small }} isUpper={layout === "over"} />
        {layout === "over" && <Cover beside={beside} name={shown.name} />}
      </div>
      <div className={cn("absolute inset-x-0", small ? "top-14" : "top-0")}>
        <SliceNumber player={player} days={days} />
      </div>
      <Readout
        viewer={home}
        board={board}
        player={player}
        values={length > 1 ? opened(series) : [{ viewer: home }]}
      >
        {small && <WindowMenu viewer={viewer} of={shown.name} board={board} at={at} onPicture />}
        <RangeBar viewer={viewer} board={board} at={at} />
      </Readout>
      <State {...parts} i={chosen} />
    </div>
  );
}

const Sides = ({ viewer: { header }, top }: { viewer: Viewer; top?: string }) => (
  <Letters
    top={top}
    across={header.letters && [header.letters.left, header.letters.right]}
    down={header.letters && [header.letters.top, header.letters.bottom]}
  />
);

const NAME = "truncate font-[600] text-caption [text-shadow:0_0_3px_#000]";

/** The name of a scan and its gray values, at the top of its pane. */
function Head({
  beside,
  board,
  player,
  at,
  days,
  i,
  pane,
  isOver,
}: Parts & { days?: number; i: number; pane: number; isOver: boolean }) {
  const all = useStore(beside.store, (s) => s.series);
  const { name, viewer } = all[i]!;
  const color = isOver ? "text-white" : "text-white/65";
  return (
    <div data-theme="dark" className="absolute inset-x-0 top-0 z-10">
      <div className="flex items-center gap-1 py-1 pr-1 pl-2.5">
        {all.length > MOST && i ? (
          <Menu
            align="start"
            trigger={
              <button type="button" className={cn(NAME, color, "pointer-events-auto underline")}>
                {name}
              </button>
            }
            items={all.slice(1).map((s, n) => ({
              label: s.name,
              checked: n + 1 === i,
              onSelect: () => beside.swap(pane, n + 1),
            }))}
          />
        ) : (
          <p className={cn(NAME, color)}>{name}</p>
        )}
        <span className="ml-auto" />
        {viewer && <WindowMenu viewer={viewer} of={name} board={board} at={at} onPicture />}
        <IconButton
          icon={Square}
          label={`Show ${name} alone`}
          keys="z"
          size="sm"
          className="pointer-events-auto"
          onClick={() => beside.set({ layout: "one", chosen: i })}
        />
      </div>
      {i === 0 && (
        <div className="-mt-2.5 relative">
          <SliceNumber player={player} days={days} />
        </div>
      )}
    </div>
  );
}

function Foot({
  board,
  player,
  at,
  series: { viewer },
  isOver,
}: Parts & { series: Series; isOver: boolean }) {
  if (!viewer) return null;
  return (
    <div className="absolute inset-x-3 bottom-2.5 flex items-end justify-end text-caption text-white/80 [text-shadow:0_0_3px_#000]">
      {isOver && <RangeBar viewer={viewer} board={board} at={at} isPane />}
      <Values of={[{ viewer }]} board={board} player={player} />
    </div>
  );
}

/** What is to be done before a scan shows the same place, or why it shows nothing. */
function State({ beside, i }: Parts & { i: number }) {
  const { name, viewer, problem, isLinked } = useStore(beside.store, (s) => s.series[i]!);
  const first = useStore(beside.store, (s) => s.series[0]!.name);
  if (i === 0) return null;
  if (problem)
    return (
      <p className="absolute inset-0 m-auto grid h-fit max-w-64 justify-items-center gap-2 text-balance text-center text-small text-white/75">
        {name} cannot be shown. {problem}
        {problem.startsWith("It could not") && (
          <span data-theme="dark" className="pointer-events-auto">
            <Button size="xs" onClick={() => beside.retry(i)}>
              Try again
            </Button>
          </span>
        )}
      </p>
    );
  if (!viewer) return <p className={LOADING}>Loading {name}</p>;
  if (isLinked) return <Arriving viewer={viewer} />;
  return (
    <div
      data-theme="dark"
      className="absolute inset-x-2 bottom-8 z-10 mx-auto flex w-fit max-w-full items-center gap-3 rounded-lg bg-black/70 py-1 pr-1 pl-3 text-small text-white/85 pointer-coarse:bottom-14"
    >
      <span
        title={`It does not say where it is in the patient. Scroll only this one to what ${first} shows`}
      >
        Scroll to the same place
      </span>
      <Button
        size="xs"
        variant="primary"
        icon={Crosshair}
        className="pointer-events-auto pointer-coarse:h-11"
        onClick={() => beside.link()}
      >
        It is the same
        <span className="pointer-coarse:hidden">
          <Kbd keys="j" />
        </span>
      </Button>
    </div>
  );
}

const LOADING = "num absolute inset-x-0 bottom-9 text-center text-caption text-white/70";

function Arriving({ viewer }: { viewer: Viewer }) {
  const { volume, screen, header } = viewer;
  const isHere = useViewer(viewer, () =>
    viewer instanceof Other && viewer.isParallel
      ? viewer.hasHere
      : volume.loaded >= header.slices && screen.isFull,
  );
  const share = useViewer(viewer, () => volume.loaded / header.slices);
  return isHere ? null : <p className={LOADING}>Loading, {percent(share)}</p>;
}

/** The scans of the patient by name: which is shown, or which lies on top. */
function Strip({
  beside,
  series,
  chosen,
  small,
  isUpper,
}: {
  beside: Beside;
  series: readonly Series[];
  chosen: number;
  small: boolean;
  isUpper: boolean;
}) {
  useEffect(() => {
    // The name of what a swipe led to comes into sight.
    const on = document.querySelector(`[data-series="${chosen}"]`);
    on?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [chosen]);
  return (
    <div
      role="group"
      aria-label={isUpper ? "Which scan lies on top" : "Which scan is shown"}
      className={cn(
        "scroll-x pointer-events-auto flex max-w-full gap-0.5 rounded-lg bg-neutral-900 p-0.5",
        small && "w-full",
      )}
    >
      {series.map(({ name }, i) =>
        isUpper && i === 0 ? null : (
          <button
            key={name}
            type="button"
            data-series={i}
            aria-pressed={i === chosen}
            title={isUpper ? undefined : `Alt and ${i + 1}`}
            onClick={() => beside.set({ chosen: i })}
            className={cn(
              "h-7 shrink-0 whitespace-nowrap rounded-md px-3 font-[560] text-small text-white/70 hover:text-white",
              "aria-pressed:bg-white/18 aria-pressed:text-white pointer-coarse:h-11",
            )}
          >
            {name}
          </button>
        ),
      )}
    </div>
  );
}

/** How much the upper scan covers. */
function Cover({ beside, name }: { beside: Beside; name: string }) {
  const cover = useStore(beside.store, (s) => s.cover);
  return (
    <div
      data-theme="dark"
      className="pointer-events-auto flex h-8 w-52 items-center gap-2.5 rounded-lg bg-neutral-900 px-3 text-small text-white/80 pointer-coarse:h-12"
    >
      <Slider
        aria-label={`How much of ${name} is seen`}
        min={0}
        max={1}
        step={0.05}
        value={cover}
        onChange={(cover) => beside.set({ cover })}
      />
      <span className="num w-9 text-right">{percent(cover)}</span>
    </div>
  );
}
