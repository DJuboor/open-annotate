/** Four weeks of somebody's work in the room of a word: who is here every day, and who stopped. */
import { cn } from "@/lib/cn";
import { count, plural } from "@/lib/format";

export const sum = (days: number[]): number => days.reduce((all, n) => all + n, 0);

export function Weeks({ days, most }: { days: number[]; most: number }) {
  const total = sum(days);
  return (
    <span className="flex items-center gap-3">
      <span
        role="img"
        aria-label={`${plural(total, "task")} finished in the last four weeks`}
        className="flex h-6 items-end gap-px"
      >
        {days.map((n, i) => (
          <span
            key={i}
            className={cn("w-[3px] rounded-full", n ? "bg-accent" : "bg-line-2")}
            style={{ height: n ? `${Math.max(16, (n / most) * 100)}%` : 3 }}
          />
        ))}
      </span>
      <span aria-hidden className={cn("num", total ? "font-[580]" : "text-ink-3")}>
        {count(total)}
      </span>
    </span>
  );
}
