import { ChevronDown, Server } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { count, LOCALE } from "@/lib/format";
import { Avatar, Skeleton } from "@/ui";
import { actorName, EventText, isForgotten, saidOf } from "../EventText";
import type { AuditEvent, Names } from "../happened";
import { byDay, dayName, type Run } from "./days";

const timeOf = (e: AuditEvent) =>
  new Date(e.created_at).toLocaleTimeString(LOCALE, { hour: "numeric", minute: "2-digit" });

/** Who did what, day by day. More of it loads as somebody scrolls. */
export function Log({
  events,
  names,
  current,
  onOpen,
  more,
  loading,
  onMore,
}: {
  events: AuditEvent[];
  names: Names;
  /** The entry whose details are open. */
  current?: string;
  onOpen: (id: string) => void;
  more: boolean;
  loading: boolean;
  onMore: () => void;
}) {
  const days = useMemo(() => byDay(events, (e) => saidOf(e, names)), [events, names]);
  const end = useRef<HTMLDivElement>(null);
  const load = useRef(onMore);
  load.current = onMore;
  // biome-ignore lint/correctness/useExhaustiveDependencies: looks again after every page
  useEffect(() => {
    if (!more || loading || !end.current) return;
    const watch = new IntersectionObserver(([at]) => at?.isIntersecting && load.current(), {
      rootMargin: "800px",
    });
    watch.observe(end.current);
    return () => watch.disconnect();
  }, [more, loading, events.length]);
  return (
    <div>
      {days.map(({ date, runs }) => (
        <section
          key={date.getTime()}
          className="mt-8 [contain-intrinsic-size:auto_40rem] [content-visibility:auto] first:mt-2"
        >
          <h2 className="mb-1 font-[600] text-body">{dayName(date)}</h2>
          <ul>
            {runs.map((run) => (
              <Entry key={run[0]!.id} run={run} names={names} current={current} onOpen={onOpen} />
            ))}
          </ul>
        </section>
      ))}
      <div ref={end} className="h-14 pt-5">
        {loading && <Skeleton className="w-2/5" />}
      </div>
    </div>
  );
}

function Entry({
  run,
  names,
  current,
  onOpen,
}: {
  run: Run;
  names: Names;
  current?: string;
  onOpen: (id: string) => void;
}) {
  const [isOpen, setOpen] = useState(false);
  const [newest] = run as [AuditEvent];
  const isRun = run.length > 1;
  const shown = isOpen || (isRun && run.some((e) => e.id === current));
  return (
    <li className="border-b">
      <button
        type="button"
        aria-expanded={isRun ? shown : undefined}
        onClick={() => (isRun ? setOpen(!shown) : onOpen(newest.id))}
        className={cn(
          "-mx-3 flex min-h-13 w-[calc(100%+1.5rem)] items-start gap-3 rounded-sm px-3 py-2.5 text-left text-body transition-colors hover:bg-hover active:bg-pressed",
          newest.id === current && !isRun && "bg-pressed",
        )}
      >
        <Who event={newest} />
        <span className="min-w-0 flex-1 text-pretty pt-1.25 [overflow-wrap:anywhere]">
          <strong className="font-[600]" title={newest.actor}>
            {actorName(newest)}
          </strong>{" "}
          <EventText event={newest} names={names} />
          {isRun && (
            <span className="ml-2 inline-flex items-center gap-0.5 whitespace-nowrap text-ink-3 text-small">
              {count(run.length)} times
              <ChevronDown
                className={cn("size-3.5 transition-transform", shown && "rotate-180")}
                aria-hidden
              />
            </span>
          )}
        </span>
        <span className="num w-26 shrink-0 pt-1.75 text-right text-ink-3 text-small max-sm:hidden">
          {newest.ip ?? (isForgotten(newest) ? "" : "This server")}
        </span>
        <time
          dateTime={newest.created_at}
          className="num shrink-0 pt-1.75 text-right text-ink-3 text-small sm:w-18"
        >
          {timeOf(newest)}
        </time>
      </button>
      {shown && isRun && (
        <ul className="mb-3 ml-11 flex flex-wrap gap-1">
          {run.map((e) => (
            <li key={e.id}>
              <button
                type="button"
                onClick={() => onOpen(e.id)}
                className={cn(
                  "num h-8 rounded-sm px-2.5 text-small transition-colors hover:bg-hover pointer-coarse:h-11",
                  e.id === current ? "bg-pressed" : "text-ink-2",
                )}
              >
                {timeOf(e)}
              </button>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

/** A face for people, also for those the server has forgotten. Programs have none. */
function Who({ event }: { event: AuditEvent }) {
  if (event.actor.includes("@") || isForgotten(event)) return <Avatar name={actorName(event)} />;
  return (
    <span className="grid size-8 shrink-0 place-items-center rounded-full bg-pressed text-ink-3">
      <Server className="size-4" aria-hidden />
    </span>
  );
}
