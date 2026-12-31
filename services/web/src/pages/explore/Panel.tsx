/** The panel beside a map: at its left edge, or on a phone that is held upright at the lower one. */
import { ArrowLeft, X } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/cn";
import { UPRIGHT, useMedia } from "@/lib/media";
import { ISLAND } from "@/shell/bar";
import { BottomSheet, IconButton, type SheetSize } from "@/ui";

const Room = createContext(() => {});

/** Makes the smallest panel of a phone half as high as the screen, for what was opened in it. */
export const useMoreRoom = () => useContext(Room);

export function Panel({ label, children }: { label: string; children: ReactNode }) {
  const isBelow = useMedia(UPRIGHT);
  const [size, setSize] = useState<SheetSize>("peek");
  const grow = useCallback(() => setSize((now) => (now === "peek" ? "half" : now)), []);
  if (isBelow) {
    return (
      <BottomSheet
        label={label}
        size={size}
        onSize={setSize}
        peek={168} // the title, a line, and the first of what is listed
        fits
        // The dock of the app lies over the end of it.
        footer={<div className="h-20" />}
      >
        <Room.Provider value={grow}>{children}</Room.Provider>
      </BottomSheet>
    );
  }
  return (
    <aside
      data-panel
      aria-label={label}
      className={cn(
        ISLAND,
        "absolute top-29 left-3 z-10 flex max-h-[calc(100%-8.25rem)] w-85 flex-col overflow-hidden lg:top-18 lg:max-h-[calc(100%-5.25rem)]",
      )}
    >
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
        {children}
      </div>
    </aside>
  );
}

/** The first line of a panel. Another one starts at the top, wherever the last was scrolled to. */
export function PanelHead({
  title,
  note,
  onBack,
  onClose,
}: {
  title: ReactNode;
  /** At the right in gray. */
  note?: ReactNode;
  onBack?: () => void;
  onClose?: () => void;
}) {
  const head = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    head.current!.parentElement!.scrollTop = 0;
  }, []);
  return (
    <header
      ref={head}
      className="sticky top-0 z-1 flex min-h-13 shrink-0 items-center gap-1.5 bg-raised px-4 pt-1 md:pt-2"
    >
      {onBack && (
        <IconButton
          icon={ArrowLeft}
          label="Back"
          keys="escape"
          className="-ml-2"
          onClick={onBack}
        />
      )}
      <h2 className="min-w-0 flex-1 truncate font-[640] text-heading">{title}</h2>
      {note && <span className="num shrink-0 text-ink-3 text-small">{note}</span>}
      {onClose && (
        <IconButton icon={X} label="Close" keys="escape" className="-mr-2" onClick={onClose} />
      )}
    </header>
  );
}
