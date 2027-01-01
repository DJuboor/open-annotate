import { cn } from "@/lib/cn";

/**
 * Where a number surely lies, as a band with a mark for the number itself. Rows that share a domain
 * show at a glance which of them overlap. The thin line across stands for 0.
 */
export function Interval({
  value,
  low,
  high,
  domain: [from, to],
  className,
}: {
  value: number;
  /** null when it is not known. */
  low?: number | null;
  high?: number | null;
  domain: readonly [number, number];
  className?: string;
}) {
  const at = (v: number) => `${((Math.min(Math.max(v, from), to) - from) / (to - from)) * 100}%`;
  return (
    <span aria-hidden className={cn("relative block h-5 min-w-16 flex-1", className)}>
      <span className="absolute inset-x-0 top-1/2 h-px bg-line-2" />
      <span className="absolute inset-y-0.5 w-px bg-ink-3" style={{ left: at(0) }} />
      {low != null && high != null && (
        <span
          className="absolute top-1/2 h-2 -translate-y-1/2 rounded-full bg-accent/35"
          style={{ left: at(low), right: `calc(100% - ${at(high)})` }}
        />
      )}
      <span
        className="absolute top-1/2 h-4 w-[3px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent"
        style={{ left: at(value) }}
      />
    </span>
  );
}
