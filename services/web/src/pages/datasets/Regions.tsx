/**
 * What is in a dataset or a project: its groups of similar items, the largest first, and those like
 * no other. A few typical pictures say better than a name what a group is.
 */
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { count, these } from "@/lib/format";
import { DOCKED, useMedia } from "@/lib/media";
import { useIsDark } from "@/lib/theme";
import { listBits } from "@/map/bits";
import { Button, PlayButton, Skeleton, SoundWave, Swatch, Thumb } from "@/ui";
import { spread } from "../explore/Chosen";
import { colorOf } from "../explore/colors";
import { hasWords, type ItemsAt, type MapItem, useKnown } from "../explore/data";
import { PanelHead, useMoreRoom } from "../explore/Panel";
import { Photos } from "../explore/Photos";
import { type Group, groupsOf, NOTHING, ODD, oddest, TYPICAL } from "../explore/slices";
import { groupIn, type MapState } from "../explore/state";
import { quoted } from "./words";

const SHOWN = 8;
/** So many groups are listed until somebody asks for the others. */
const ROWS = 40;
/** A recording takes a line of its own. */
const LINES = 5;

export function Regions({
  map,
  title,
  say,
  beside,
  note,
}: {
  map: MapState;
  title: string;
  /** 3 → 3 images */
  say: (n: number) => string;
  /** What stands beside the title, where there is no other room for it. */
  beside?: ReactNode;
  note?: ReactNode;
}) {
  const { made, points, shown, total, items, layer, group, setGroup, setArea } = map;
  const isDark = useIsDark();
  const isDocked = useMedia(DOCKED);
  const grow = useMoreRoom();
  const open = group?.id ?? null;
  /**
   * The group to scroll to: on a desk the one that was opened, whose photos may be out of sight,
   * and on a phone the one that was closed, because it had taken the place of the list.
   */
  const last = useRef(open);
  const odd = useMemo(() => oddest(points.oddness, shown, total), [points, shown, total]);
  const groups = useMemo(
    () => groupsOf(made.regions, points.regionOf, shown),
    [made, points, shown],
  );
  const rows = useMemo((): Group[] => {
    const like = { id: ODD, name: "Like nothing else", size: odd.length };
    return odd.length ? [...groups, { ...like, typical: [...odd.subarray(0, TYPICAL)] }] : groups;
  }, [groups, odd]);
  const bits = group?.bits;
  const isHeard = map.scope.modality === "audio";
  const most = isHeard ? LINES : SHOWN;

  const some = useMemo(() => {
    if (!bits) return [];
    const typical = rows.find((group) => group.id === open)?.typical ?? [];
    // The row shows the typical ones already. On a phone, only what was opened is there.
    const isNew = (n: number) => isDocked || !typical.includes(n);
    if (open === ODD) return [...odd.filter(isNew).subarray(0, most)];
    return spread(listBits(bits).filter(isNew), most);
  }, [bits, open, rows, odd, isDocked, most]);
  useKnown(items);
  // Of a recording only the first is heard and read, and there may be hundreds of voices.
  const [isAll, setAll] = useState(false);
  const listed = isAll || rows.length <= ROWS + 2 ? rows : rows.slice(0, ROWS);
  useEffect(() => {
    const typical = listed.flatMap((row) => (isHeard ? row.typical.slice(0, 1) : row.typical));
    items.need([...typical, ...some]);
  }, [items, listed, some, isHeard]);

  const colorAt = (n: number) => {
    const code = layer?.by === "region" ? layer.codes[n]! : NOTHING;
    return code === NOTHING ? null : colorOf(layer!, code, isDark);
  };
  const close = () => {
    setGroup(null);
    map.map.current?.fit();
  };
  const inside = (group: Group) => (
    <>
      <Photos items={items} points={some} onOpen={map.setOpen} className="mt-1 grid-cols-4" />
      {group.id === ODD && (
        <p className="mt-2 text-caption text-ink-2">
          Empty, broken or wrong files are often among these.
        </p>
      )}
      <Button className="mt-2.5 w-full" onClick={() => bits && setArea(bits)}>
        Choose {these(group.size)}
      </Button>
    </>
  );
  const opened = rows.find((group) => group.id === open);
  const isText = hasWords(map.scope) || isHeard;
  if (isDocked && opened) {
    return (
      <>
        <PanelHead
          key={opened.id}
          title={opened.name ?? say(opened.size)}
          note={opened.name && say(opened.size)}
          onBack={close}
        />
        <div className="px-4 pb-4">{inside(opened)}</div>
      </>
    );
  }
  return (
    <>
      <PanelHead title={title} note={beside} />
      {note && <div className="px-4 pb-2">{note}</div>}
      <ul className="px-1.5 pb-2">
        {listed.map((group) => {
          const isOpen = group.id === open;
          const first = items.at(group.typical[0]!);
          const color = group.id === ODD ? null : colorAt(group.typical[0]!);
          return (
            <li
              key={group.id}
              ref={(row) => {
                if (!row || last.current !== group.id) return;
                last.current = null;
                row.scrollIntoView({ block: isDocked ? "center" : "nearest" });
              }}
              className={cn("relative rounded-md transition-colors", isOpen && "bg-hover")}
            >
              {isHeard && first && (
                <PlayButton
                  recording={first}
                  className="absolute top-2 left-2.5 size-8 pointer-coarse:top-1 pointer-coarse:size-11"
                />
              )}
              <button
                type="button"
                aria-expanded={isOpen}
                onClick={() => {
                  if (isOpen) return close();
                  setGroup(group.id);
                  map.map.current?.flyTo(groupIn(points, shown, group.id));
                  last.current = group.id;
                  grow();
                }}
                className={cn(
                  "flex w-full items-center gap-3 rounded-md px-2.5 py-1.5 text-left",
                  isText && "min-h-10 max-md:min-h-11",
                  isHeard && "min-h-12 pl-12.5 pointer-coarse:min-h-13 pointer-coarse:pl-16",
                  !isOpen && "hover:bg-hover",
                )}
              >
                {isText ? (
                  <Words name={group.name} of={first} />
                ) : (
                  <Strip points={group.typical} items={items} />
                )}
                <span
                  className={cn(
                    "flex min-w-0 flex-col items-end text-small",
                    !isText && "flex-1 items-start",
                  )}
                >
                  {!isText && group.name && (
                    <span className="line-clamp-2 font-[560] leading-snug first-letter:uppercase">
                      {group.name}
                    </span>
                  )}
                  <span className="num flex items-center gap-1.5 text-ink-3">
                    {color && <Swatch color={color} className="rounded-full" />}
                    {count(group.size)}
                  </span>
                </span>
              </button>
              {isOpen && <div className="animate-fade px-2.5 pb-2.5">{inside(group)}</div>}
            </li>
          );
        })}
        {listed.length < rows.length && (
          <li>
            <button
              type="button"
              onClick={() => setAll(true)}
              className="min-h-10 w-full rounded-md px-2.5 text-left text-ink-3 text-small hover:bg-hover hover:text-ink pointer-coarse:min-h-11"
            >
              {count(rows.length - listed.length)} more
            </button>
          </li>
        )}
      </ul>
    </>
  );
}

/** A few pictures side by side, in the same width for every row. */
function Strip({ points, items }: { points: number[]; items: ItemsAt }) {
  return (
    <span className="grid w-45 shrink-0 grid-cols-4 gap-0.5 max-md:w-50">
      {points.map((n) => {
        const item = items.at(n);
        return item ? (
          // A white page has an edge on a white panel as well.
          <span
            key={n}
            className="relative block after:absolute after:inset-0 after:rounded-sm after:inset-ring after:inset-ring-line"
          >
            <Thumb item={item} className="aspect-square w-full rounded-sm" />
          </span>
        ) : (
          <Skeleton key={n} className="aspect-square h-auto w-full rounded-sm" />
        );
      })}
    </span>
  );
}

/** What texts have in common, if there is a name for it, and how the most typical one begins. */
function Words({ name, of: item }: { name: string | null; of: MapItem | null | undefined }) {
  const text = item?.speech ? quoted(item.speech) : item?.preview;
  return (
    <span className="min-w-0 flex-1 text-small">
      {name && <span className="block truncate font-[560] first-letter:uppercase">{name}</span>}
      {!item ? (
        item === undefined && <Skeleton className="w-4/5" />
      ) : !text && item.modality === "audio" ? (
        <SoundWave recording={item} className={name ? "h-4" : "h-7"} />
      ) : (
        <span
          dir="auto"
          className={cn("block truncate", name ? "text-caption text-ink-3" : "font-[560]")}
        >
          {text}
        </span>
      )}
    </span>
  );
}
