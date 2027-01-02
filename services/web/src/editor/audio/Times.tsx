/** When a label begins and ends, in a few words, and the fields for exactly that. */
import { clock } from "@/lib/format";
import { useEditor } from "../context";
import { Exact } from "../panels";
import { type Area, lengthOf, type Segment } from "./segments";
import { Typed } from "./Typed";
import { useTape } from "./useTape";

/** To the microsecond, without the rest that a division leaves, such as 3.4948449999999999. */
const inSeconds = (ms: number): number => Number((ms / 1000).toFixed(6));

export function Times({ segment }: { segment: Segment }) {
  const tape = useTape();
  const readOnly = useEditor((s) => s.readOnly);
  const { start, end, band } = segment;
  // Of sounds in words, a tenth of a second is most of it.
  const isFine = tape.layers.areUsed && end - start < 1000;
  const length = isFine ? `${Math.round(end - start)} ms` : lengthOf(segment);
  const shown =
    start === end ? clock(start, 3) : `${clock(start + 0.5, isFine ? 2 : 1)}, ${length}`;
  if (readOnly || tape.parts) return <span className="px-1.5">{shown}</span>;
  return (
    <Exact label={band ? "Times and frequencies" : "Start and end"} shown={shown}>
      <TimeFields segment={segment} />
    </Exact>
  );
}

export function TimeFields({ segment }: { segment: Segment }) {
  const tape = useTape();
  const readOnly = useEditor((s) => s.readOnly);
  const { duration_ms } = useEditor((s) => s.workspace.item);
  const { start, end, band } = segment;
  const field = (name: string, value: number, change: (typed: number) => Partial<Area>) => (
    <Typed
      label={name}
      value={value}
      disabled={readOnly}
      onChange={(typed) =>
        typed !== null &&
        // Only this one changes, and not what ends with it in another layer.
        tape.setTimes(segment, { start, end, band, ...change(typed) }, undefined, true)
      }
    />
  );
  if (tape.isMoment(segment.label.class_id))
    return field("At, s", inSeconds(start), (s) => ({ start: s * 1000, end: s * 1000 }));
  return (
    <>
      <div className="grid grid-cols-3 gap-x-3">
        {field("Starts, s", inSeconds(start), (s) => ({ start: s * 1000 }))}
        {field("Ends, s", inSeconds(end), (s) => ({ end: s * 1000 }))}
        {field("Length, s", inSeconds(end - start), (s) => ({ end: start + s * 1000 }))}
      </div>
      {band && (
        <div className="grid grid-cols-2 gap-x-3">
          {field("Lowest, Hz", band.low, (low) => ({ band: { ...band, low } }))}
          {field("Highest, Hz", band.high, (high) => ({ band: { ...band, high } }))}
        </div>
      )}
      {duration_ms != null && end > duration_ms && (
        <p className="text-bad text-caption">It ends after the recording.</p>
      )}
    </>
  );
}
