/**
 * Dividing a recording into steps that follow each other: one key says that the next one begins, and
 * an edge that two of them share is one edge.
 */
import type { Range, Segment } from "../audio/segments";
import { type Label, newId } from "../types";
import { channelsOf, type Plot } from "./plot";

const START = 500; // ms from the start of a recording in which people mean its start

/** The class of the steps: the first one in the label schema that marks stretches of time. */
export const stepClass = (plot: Plot) => plot.classes.find((c) => !c.moments);

/** Says that a step ends at the cursor and the next begins. Returns the one that begins. */
export function nextBegins(plot: Plot): string | null {
  const { session } = plot;
  const owner = stepClass(plot);
  if (!owner || session.state.readOnly || !plot.copy) return null;
  const at = plot.sampleAt(plot.now);
  const steps = plot.segments.filter((s) => s.label.class_id === owner.id && s.end > s.start);
  const there = steps.find((s) => s.start === at);
  if (there) {
    session.select([there.id]);
    return there.id;
  }
  const open = steps.find((s) => s.start < at && at < s.end);
  const isFirst = at < START && !steps.some((s) => s.start < at);
  const start_ms = isFirst ? 0 : at;
  const end_ms = open?.end ?? steps.find((s) => s.start > at)?.start ?? plot.duration;
  if (end_ms <= start_ms) return null;
  const id = newId();
  const { channels } = open?.label.data ?? {};
  session.change((draft) => {
    if (open) draft.put({ ...open.label, data: { ...open.label.data, end_ms: at } });
    draft.put({
      id,
      class_id: owner.id,
      kind: "segment",
      data: { start_ms, end_ms, ...(channels && { channels }) },
      attributes: {},
      source: "human",
      confidence: null,
      edited: false,
    } as Label);
  });
  session.select([id]);
  return id;
}

export interface Moved {
  range: Range;
  /** What touches it there and gives way, with its new times. */
  others: Map<string, Range>;
}

/**
 * What happens when one edge of a stretch moves: stretches that touch it there move along, so that
 * no gap opens and nothing lies over each other. They never become shorter than a sample.
 */
export function withTouching(plot: Plot, segment: Segment, range: Range): Moved {
  const others = new Map<string, Range>();
  const isStart = range.start !== segment.start;
  const isStretch = segment.end > segment.start;
  if (!isStretch || isStart === (range.end !== segment.end)) return { range, others };
  const channels = String(channelsOf(segment.label));
  const touching = plot.segments.filter(
    (s) =>
      s.id !== segment.id &&
      s.end > s.start &&
      (isStart ? s.end === segment.start : s.start === segment.end) &&
      String(channelsOf(s.label)) === channels,
  );
  let at = isStart ? range.start : range.end;
  for (const s of touching)
    at = isStart ? Math.max(at, plot.stepped(s.start, 1)) : Math.min(at, plot.stepped(s.end, -1));
  for (const s of touching)
    others.set(s.id, isStart ? { start: s.start, end: at } : { start: at, end: s.end });
  return {
    range: isStart ? { start: at, end: range.end } : { start: range.start, end: at },
    others,
  };
}
