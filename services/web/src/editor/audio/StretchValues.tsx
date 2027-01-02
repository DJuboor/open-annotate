/** What is measured of the selected stretch, in one line, and the table of all stretches like it. */
import { Download } from "lucide-react";
import { useEffect, useState } from "react";
import { saveFile } from "@/lib/save";
import { Button, Tooltip, toast } from "@/ui";
import { useEditor } from "../context";
import type { Reading } from "./curves";
import type { Segment } from "./segments";
import { useTape, useTapeState } from "./useTape";
import { tableOf } from "./valuesTable";

const LONGEST = 60_000; // ms that are measured without being asked

export function StretchValues({ segment }: { segment: Segment }) {
  const tape = useTape();
  const samples = useTapeState((s) => s.samples);
  const ranges = useTapeState((s) => s.ranges);
  const [reading, setReading] = useState<Reading | null>(null);
  const [done, setDone] = useState<number | null>(null);
  const { start, end } = segment;
  const isReady = typeof samples !== "string";
  // biome-ignore lint/correctness/useExhaustiveDependencies: other ranges are other curves
  useEffect(() => {
    setReading(null);
    if (!isReady || end - start > LONGEST) return;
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
  }, [tape, start, end, isReady, ranges]);
  const name = tape.nameOf(segment);
  const count = useEditor((s) => {
    let found = 0;
    for (const l of s.labels.values()) if (l.class_id === segment.label.class_id) found++;
    return found;
  });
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
    <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-4 gap-y-1 px-0.5">
      <Tooltip content={start === end ? null : "The pitch is the mean, formants are in the middle"}>
        <p className="num text-ink-2">{reading && inWords(reading)}</p>
      </Tooltip>
      <Button size="xs" variant="ghost" icon={Download} disabled={done !== null} onClick={save}>
        {done === null
          ? count === 1
            ? "Save as a table"
            : `Save all ${count.toLocaleString()} as a table`
          : `Measured ${done} of ${count}`}
      </Button>
    </div>
  );
}

function inWords({ pitch, formants, loudness }: Reading): string {
  const whole = (hz: number) => Math.round(hz).toLocaleString();
  const [first, second] = formants;
  const found = [first, second].filter((hz) => hz != null).map(whole);
  return [
    pitch == null ? "No pitch" : `Pitch ${whole(pitch)} Hz`,
    found.length && `formants ${found.join(" and ")} Hz`,
    loudness != null && `${loudness.toFixed(1)} dB`,
  ]
    .filter(Boolean)
    .join(", ");
}
