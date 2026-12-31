/**
 * The bar above the pages of one project or one dataset: what it is called, its pages, and the way
 * into the work. A page may put its search into it. Over a page that fills the window, such as a
 * map, it lies as separate pieces, so what is behind them shows.
 */
import { ChevronLeft } from "lucide-react";
import {
  createContext,
  type ReactNode,
  use,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router";
import { cn } from "@/lib/cn";
import { IconLink, LinkTabs } from "@/ui";

interface Bar {
  slot: HTMLElement | null;
  setFloats: (floats: boolean) => void;
}

const BarContext = createContext<Bar | null>(null);

/** What floats over a map or a picture. */
export const ISLAND = "rounded-md bg-raised shadow-pop";

export function WithBar({
  back,
  to,
  cover,
  name,
  tabs,
  action,
  children,
}: {
  back: { to: string; label: string };
  /** The first page, which the name leads to. */
  to: string;
  cover: ReactNode;
  name: string;
  tabs: Parameters<typeof LinkTabs>[0]["tabs"];
  action?: ReactNode;
  children: ReactNode;
}) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [floats, setFloats] = useState(false);
  const bar = useMemo(() => ({ slot, setFloats }), [slot]);
  const island = floats && cn(ISLAND, "pointer-events-auto");
  const several = tabs.filter(Boolean).length > 1; // who only labels has one page
  return (
    <>
      <header
        data-tall-bar={several || undefined} // messages on phones keep clear of it
        className={cn(
          "top-0 z-20 flex flex-wrap content-center items-center gap-x-2 gap-y-1 lg:h-17 lg:flex-nowrap",
          several ? "h-28" : "h-17",
          floats
            ? "pointer-events-none absolute inset-x-0 px-3 max-md:fixed max-md:mt-[env(safe-area-inset-top)]"
            : "sticky bg-canvas px-2 sm:px-4",
        )}
      >
        {/* A long name gives way first, so that what is beside it stays whole. */}
        <div
          className={cn("min-w-0 max-lg:flex-1 lg:min-w-36 lg:shrink-[9999]", !floats && "lg:mr-2")}
        >
          <div
            data-panel={floats || undefined}
            className={cn("flex w-fit max-w-full items-center", island && cn(island, "p-1 pr-1.5"))}
          >
            <IconLink icon={ChevronLeft} label={back.label} to={back.to} />
            <Link
              to={to}
              viewTransition
              className="flex min-w-0 items-center gap-2.5 rounded-sm pr-2 lg:max-w-68"
            >
              {cover}
              <span className="truncate font-[640] text-[0.9375rem] tracking-[-0.01em]">
                {name}
              </span>
            </Link>
          </div>
        </div>
        {several && (
          <div
            data-panel={floats || undefined}
            className={cn(
              "min-w-0 max-lg:order-last",
              island ? cn(island, "max-w-full p-1") : "max-lg:basis-full max-lg:px-2",
            )}
          >
            <LinkTabs aria-label={name} tabs={tabs} />
          </div>
        )}
        {/* Whoever types in a search here gets room for a sentence, and the tabs give way. */}
        <div
          ref={setSlot}
          className={cn(
            "@container ml-auto flex min-w-0 justify-end gap-2 transition-[min-width] duration-200 has-[input:focus]:min-w-120 has-[input:not(:placeholder-shown)]:min-w-120 max-lg:contents lg:flex-1",
            floats && "lg:min-w-54",
          )}
        />
        {action && <div className={cn(floats && "pointer-events-auto")}>{action}</div>}
      </header>
      {/* Beside the header and not around it, or the header would scroll away with a long page. Such a
          page grows out of this box, so the room above the dock on phones comes after it again. */}
      <div
        className={
          floats
            ? "h-full"
            : cn(
                "lg:h-[calc(100%-4.25rem)]",
                several ? "h-[calc(100%-7rem)]" : "h-[calc(100%-4.25rem)]",
                "max-md:after:block max-md:after:h-[calc(5.5rem+env(safe-area-inset-bottom))]",
              )
        }
      >
        <BarContext value={bar}>{children}</BarContext>
      </div>
    </>
  );
}

/** Puts something of a page into the bar. */
export function InBar({ children }: { children: ReactNode }) {
  const slot = use(BarContext)?.slot;
  return slot ? createPortal(children, slot) : null;
}

/** Lets the bar lie over the page as long as the page is there. */
export function useFloatingBar(): void {
  const setFloats = use(BarContext)?.setFloats;
  useLayoutEffect(() => {
    setFloats?.(true);
    return () => setFloats?.(false);
  }, [setFloats]);
}

/**
 * Where the pieces of the bar and other panels lie over an element, in pixels from its corner. Call
 * it in the component that has the element: a child would ask before the element is there.
 */
export function usePanels(over: { current: HTMLElement | null }): DOMRect[] {
  const [panels, setPanels] = useState<DOMRect[]>([]);
  const last = useRef("");
  useLayoutEffect(() => {
    const frame = over.current;
    if (!frame) return;
    const sizes = new ResizeObserver(() => measure());
    const measure = () => {
      const from = frame.getBoundingClientRect();
      const found = [...document.querySelectorAll<HTMLElement>("[data-panel]")];
      const next = found
        .map((panel) => {
          sizes.observe(panel);
          const { x, y, width, height } = panel.getBoundingClientRect();
          return new DOMRect(x - from.x, y - from.y, width, height);
        })
        .filter((r) => r.width > 0 && r.height > 0);
      const key = next.map((r) => [r.x, r.y, r.width, r.height].map(Math.round)).join(";");
      if (key === last.current) return;
      last.current = key;
      setPanels(next);
    };
    measure();
    sizes.observe(frame);
    // Panels come and go. Their own size is watched, but not that another one appears.
    const changes = new MutationObserver(measure);
    changes.observe(document.body, { childList: true, subtree: true });
    return () => {
      sizes.disconnect();
      changes.disconnect();
    };
  }, [over]);
  return panels;
}
