/** When a label is and on which channels, in a few words for the bar, and as fields. */
import { useState } from "react";
import { cn } from "@/lib/cn";
import { Field, Input } from "@/ui";
import { type Range, type SegmentLabel, segmentsOf } from "../audio/segments";
import { useEditor } from "../context";
import type { Plot } from "./plot";
import { usePlot, usePlotState } from "./usePlot";

/**
 * 0:03.21, 1.40 s, and its channels where it is not about all of them. What has a name in words says
 * only how long it is, because the list beside it says when it begins.
 */
export function whenOf(plot: Plot, { data }: SegmentLabel): string {
  const { start_ms, end_ms, channels, text } = data;
  return [
    !text && plot.timeOf(start_ms),
    end_ms > start_ms && plot.scale.length(end_ms - start_ms),
    channels && (channels.length > 1 ? `${channels.length} channels` : channels[0]),
  ]
    .filter(Boolean)
    .join(", ");
}

export function When({ label }: { label: SegmentLabel }) {
  const plot = usePlot();
  const copy = usePlotState((s) => s.copy) && plot.source;
  const segment = useEditor((s) => segmentsOf(s.labels).find(({ id }) => id === label.id));
  const readOnly = useEditor((s) => s.readOnly);
  usePlotState((s) => s.byClock);
  if (!copy || !segment) return null;
  const { start, end } = segment;
  const { channels } = label.data;
  const own = new Set(channels ?? copy.channels.map((c) => c.name));
  const set = (times: Range) => plot.setTimes(segment, times);
  return (
    <>
      <div className="flex gap-2">
        {end > start ? (
          <>
            <Time label="From" ms={start} most={end} onChange={(at) => set({ start: at, end })} />
            <Time label="To" ms={end} least={start} onChange={(at) => set({ start, end: at })} />
          </>
        ) : (
          <Time label="At" ms={start} onChange={(at) => set({ start: at, end: at })} />
        )}
      </div>
      {copy.channels.length > 1 && (
        <div>
          <p className="mb-1.5 text-caption text-ink-3">
            {channels
              ? `On ${channels.length} of ${copy.channels.length} channels`
              : "On all channels"}
          </p>
          <div className="flex max-h-32 flex-wrap gap-1 overflow-y-auto">
            {copy.channels.map(({ name }) => (
              <button
                key={name}
                type="button"
                aria-pressed={own.has(name)}
                disabled={readOnly}
                onClick={() => {
                  // From all channels, the first choice is the only one it is about.
                  const next = !channels
                    ? [name]
                    : own.has(name)
                      ? channels.filter((c) => c !== name)
                      : copy.channels.flatMap((c) =>
                          own.has(c.name) || c.name === name ? [c.name] : [],
                        );
                  plot.setChannels(segment, next);
                }}
                className={cn(
                  "max-w-full truncate rounded-full px-2.5 py-0.5 text-caption pointer-coarse:py-2",
                  channels && own.has(name)
                    ? "bg-accent-soft text-accent-ink"
                    : "bg-field text-ink-2",
                )}
              >
                {name}
              </button>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

/** One time to type. It counts when somebody leaves the field or presses Enter. */
function Time({
  label,
  ms,
  least = 0,
  most = Number.POSITIVE_INFINITY,
  onChange,
}: {
  label: string;
  ms: number;
  least?: number;
  most?: number;
  onChange: (ms: number) => void;
}) {
  const { scale, duration } = usePlot();
  const readOnly = useEditor((s) => s.readOnly);
  const [text, setText] = useState<string | null>(null);
  const said = scale.at(ms, scale.axis.ms! / 1000);
  // A time of the day comes again every day: the one that is closest is meant.
  const typed = text === null ? ms : scale.read(text, Math.max(least, ms - 43_200_000), duration);
  const error =
    typed === null
      ? `Type it as ${said}`
      : typed < least || typed > most
        ? "It would end before it begins"
        : null;
  const done = () => {
    if (text === null || typed === null || error) return;
    onChange(typed);
    setText(null);
  };
  return (
    <Field label={label} error={error} className="flex-1">
      <Input
        size="sm"
        value={text ?? said}
        disabled={readOnly}
        className="num"
        onChange={(event) => setText(event.target.value)}
        onBlur={done}
        onKeyDown={(event) => event.key === "Enter" && done()}
      />
    </Field>
  );
}
