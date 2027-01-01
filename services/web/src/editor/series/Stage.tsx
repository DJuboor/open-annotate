/** The recording itself: all of it in a strip at the top, and the part in view with its channels. */
import { FunnelX } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Spinner } from "@/ui";
import { Canvas } from "./canvas";
import { Gutter } from "./Gutter";
import { mountOverview } from "./overview";
import { usePlot, usePlotState } from "./usePlot";

const GUTTER = 178;

export function Stage({
  small,
  isFailed,
  onCanvas,
}: {
  /** Names of channels lie on them, because there is no room beside them. */
  small: boolean;
  isFailed: boolean;
  onCanvas?: (canvas: Canvas | null) => void;
}) {
  const plot = usePlot();
  const host = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const overview = useRef<HTMLDivElement>(null);
  const [tops, setTops] = useState<number[]>([]);
  const isThere = usePlotState((s) => s.copy !== null);
  const isBare = usePlotState((s) => s.bare);
  useEffect(() => {
    const gutter = small ? 0 : GUTTER;
    const canvas = new Canvas(host.current!, box.current!, plot, gutter, small, setTops);
    const forget = mountOverview(overview.current!, plot);
    onCanvas?.(canvas);
    return () => {
      onCanvas?.(null);
      canvas.destroy();
      forget();
    };
  }, [plot, small, onCanvas]);
  return (
    <>
      <div
        ref={overview}
        className="relative h-9 shrink-0 cursor-pointer touch-none overflow-hidden bg-sunken"
      />
      <div
        ref={host}
        tabIndex={-1}
        role="application"
        aria-label="Channels of the recording with labels. The list of labels works with the keyboard."
        style={{ "--gutter": `${GUTTER}px` } as React.CSSProperties}
        className="relative flex min-h-0 flex-1 touch-pan-y select-none flex-col overflow-hidden outline-none [-webkit-touch-callout:none]"
      >
        <div ref={box} className="relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
          <Gutter tops={tops} small={small} />
        </div>
        {isBare && (
          <button
            type="button"
            onClick={() => plot.setBare(false)}
            className="absolute bottom-3 left-1/2 z-3 flex h-9 -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-full bg-ink px-4 font-[560] text-small text-surface shadow-pop pointer-coarse:h-11"
          >
            <FunnelX aria-hidden className="size-4" />
            Filters are off. Turn them on
          </button>
        )}
        {!isThere && !isFailed && (
          <div className="absolute inset-0 grid place-items-center">
            <Spinner />
          </div>
        )}
      </div>
    </>
  );
}
