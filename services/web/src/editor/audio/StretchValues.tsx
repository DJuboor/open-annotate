/** What is measured of the selected stretch, and the table of all stretches like it. */
import { Download } from "lucide-react";
import { useEffect, useState } from "react";
import { saveFile } from "@/lib/save";
import { Button, toast } from "@/ui";
import { useEditor } from "../context";
import type { Reading } from "./curves";
import type { Segment } from "./segments";
import { useTape, useTapeState } from "./useTape";
import { tableOf } from "./valuesTable";

const LONGEST = 60_000; // ms that are measured without being asked

export function StretchValues({ segment }: { segment: Segment }) {
  const tape = useTape();
  const isOn = useTapeState((s) => s.lines.size > 0 && s.spectrum);
  const samples = useTapeState((s) => s.samples);
  const ranges = useTapeState((s) => s.ranges);
  const [reading, setReading] = useState<Reading | null>(null);
  const [done, setDone] = useState<number | null>(null);
  const { start, end } = segment;
  const isReady = typeof samples !== "string";
  // biome-ignore lint/correctness/useExhaustiveDependencies: other ranges are other curves
  useEffect(() => {
    setReading(null);
    if (!isOn || !isReady || end - start > LONGEST) return;
    let isGone = false;
    // An edge that is moved is measured once it rests.
    const timer = setTimeout(() => {
      tape.curves?.over({ start, end }).then(
        (found) => !isGone && setReading(found),
        () => {},
      );
    }, 120);
    return () => {
      isGone = true;
      clearTimeout(timer);
    };
  }, [tape, start, end, isOn, isReady, ranges]);
  const name = tape.nameOf(segment);
  const count = useEditor((s) => {
    let found = 0;
    for (const l of s.labels.values()) if (l.class_id === segment.label.class_id) found++;
    return found;
  });
  if (!isOn) return null;
  const hz = (value: number | null | undefined) =>
    value == null ? "none" : `${Math.round(value).toLocaleString()} Hz`;
  const rows: [string, string][] = reading
    ? [
        [start === end ? "Pitch" : "Mean pitch", hz(reading.pitch)],
        ["First formant", hz(reading.formants[0])],
        ["Second formant", hz(reading.formants[1])],
        ["Loudness", reading.loudness === null ? "none" : `${reading.loudness.toFixed(1)} dB`],
      ]
    : [];
  const save = async () => {
    const { item } = tape.session.state.workspace;
    setDone(0);
    try {
      const table = await tableOf(tape, segment.label.class_id, item.key, setDone);
      saveFile(`${item.key.replace(/^.*\//, "").replace(/\.\w+$/, "")} ${name}.csv`, table);
    } catch {
      toast("The sound could not be read. Check your connection and try again");
    }
    setDone(null);
  };
  return (
    <div className="space-y-2">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 text-small">
        {rows.map(([what, value]) => (
          <div key={what} className="contents">
            <dt className="text-ink-3">{what}</dt>
            <dd className="num text-right">{value}</dd>
          </div>
        ))}
      </dl>
      {start !== end && reading && (
        <p className="text-caption text-ink-3">Formants are those in its middle.</p>
      )}
      <Button size="sm" className="w-full" disabled={done !== null} onClick={save}>
        <Download aria-hidden />
        {done === null
          ? count === 1
            ? "Save them as a table"
            : `Save a table of all ${count.toLocaleString()}`
          : `Measured ${done} of ${count}`}
      </Button>
    </div>
  );
}
