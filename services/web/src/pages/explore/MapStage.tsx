/** A map that fills the page: its search, its tools, and one panel for what somebody looks at. */
import { Search } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { DOCKED, UPRIGHT, useMedia } from "@/lib/media";
import { useShortcuts } from "@/lib/shortcuts";
import type { MapMark } from "@/map/stage";
import { InBar, ISLAND, useFloatingBar, usePanels } from "@/shell/bar";
import { type Filter, FilterButton, IconButton } from "@/ui";
import { Board } from "./Board";
import type { MapItem } from "./data";
import { FindInput } from "./FindInput";
import { ItemPanel } from "./ItemPanel";
import { Panel } from "./Panel";
import { Results } from "./Results";
import type { MapState } from "./state";

export function MapStage({
  map,
  hasText,
  label,
  home,
  listed,
  area,
  filters,
  switcher,
  source,
  marks,
  onMark,
  onDetails,
  onBack,
  onLeave,
  children,
}: {
  map: MapState;
  /** Whether some of the items can be found by words in them. */
  hasText: boolean;
  /** What the panel is for while nothing is chosen. */
  label: string;
  /** The panel while nothing is chosen. */
  home: ReactNode;
  /** The layer whose values that panel lists, so that they need not stand there twice. */
  listed?: string;
  /** The panel for an area that somebody chose. */
  area: ReactNode;
  filters: Filter[];
  switcher: ReactNode;
  /** Chooses the dataset, where there are several. */
  source?: ReactNode;
  marks?: MapMark[];
  onMark?: (id: string) => void;
  /** Opens everything about an item beside the map. */
  onDetails: (item: MapItem) => void;
  /** Closes what the page has opened for an area, before the area itself is closed. */
  onBack?: () => void;
  /** Closes what the page shows on the map while nothing else is open. */
  onLeave?: () => void;
  children?: ReactNode;
}) {
  useFloatingBar();
  const isDocked = useMedia(DOCKED);
  const isBelow = useMedia(UPRIGHT);
  const { one } = useAddress();
  const frame = useRef<HTMLDivElement>(null);
  const avoid = usePanels(frame);
  const { open, aside, search } = map;
  const isOpen = open !== null || !!aside;

  // What a search finds may lie anywhere, so the whole map shows where it glows.
  const asked = search && (search.words ?? search.like);
  useEffect(() => {
    if (asked) map.map.current?.fit();
  }, [asked, map.map]);

  const [isLooking, setLooking] = useState(!!one("find"));
  // Escape closes what lies on top, one after the other.
  useShortcuts(
    [
      {
        keys: "escape",
        run: () => {
          if (isOpen) map.setOpen(null);
          else if (onBack) onBack();
          else if (map.area) map.setArea(null);
          else if (search) map.endSearch();
          else if (map.group) {
            map.setGroup(null);
            map.map.current?.fit();
          } else onLeave?.();
        },
      },
    ],
    isOpen || !!map.area || !!search || !!map.group || !!onBack || !!onLeave,
  );

  useShortcuts([
    {
      keys: "mod+a",
      label: "Select all",
      group: "Map",
      run: () => {
        map.setOpen(null);
        map.setGroup(null);
        map.setArea(map.shown);
      },
    },
  ]);

  const panel = isOpen ? (
    <ItemPanel map={map} onClose={() => map.setOpen(null)} onDetails={onDetails} />
  ) : map.area ? (
    area
  ) : search ? (
    <Results map={{ ...map, search }} hasText={hasText} />
  ) : (
    home
  );
  return (
    // In front of the fading at the end of other pages: the sheet ends above the dock by itself.
    <div
      className={cn(
        "flex h-full flex-col max-md:fixed max-md:inset-0 max-md:z-6 max-md:h-auto",
        !isBelow && "max-md:bottom-[calc(4.5rem+env(safe-area-inset-bottom))]",
      )}
    >
      <div ref={frame} className="relative min-h-0 flex-1 overflow-hidden">
        <Board
          map={map}
          frame={frame}
          avoid={avoid}
          marks={marks}
          onMark={onMark}
          source={source}
          listed={listed}
          finding={
            isDocked && (
              <>
                <IconButton
                  icon={Search}
                  label="Look for something"
                  size="md"
                  pressed={isLooking}
                  onClick={() => setLooking(!isLooking)}
                />
                <FilterButton icon filters={filters} />
              </>
            )
          }
        />
        {isDocked && isLooking && (
          <div
            data-panel
            className={cn(
              ISLAND,
              "absolute inset-x-3 top-[calc(env(safe-area-inset-top)+7.25rem)] z-20 p-1",
            )}
          >
            <FindInput autoFocus className="w-full [&_input]:border-transparent" />
          </div>
        )}
        {!isBelow && <Panel label={label}>{panel}</Panel>}
      </div>
      {isBelow && <Panel label={label}>{panel}</Panel>}
      {!isDocked && (
        <InBar>
          <div
            data-panel
            className={cn(
              ISLAND,
              "pointer-events-auto flex min-w-0 max-w-lg items-center gap-1 p-1 @min-sm:flex-1",
            )}
          >
            <FindInput className="w-auto min-w-0 flex-1 @max-sm:w-9 @max-sm:flex-none [&_input]:border-transparent [&_input]:bg-transparent @max-sm:[&_input]:cursor-pointer @max-sm:[&_input]:pr-0" />
            <FilterButton icon filters={filters} />
            {switcher}
          </div>
        </InBar>
      )}
      {children}
    </div>
  );
}

/** What the filters let through, above the panel of a map while some are in use. */
export function Matching({ words, children }: { words: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-b px-4 py-3">
      <p className="num basis-full font-[600] text-small">{words}</p>
      {children}
    </div>
  );
}
