/** A table of what is measured in all stretches of a class, for R, Python or a spreadsheet. */
import type { Curves, Reading } from "./curves";
import type { Layers } from "./layers";
import type { Segment } from "./segments";

interface Measured {
  readonly layers: Layers;
  readonly segments: readonly Segment[];
  readonly curves: Pick<Curves, "over"> | null;
}

const quoted = (value: string) => (/[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value); // biome-ignore format: one thought
const rounded = (value: number | null | undefined, digits: number) => value == null ? "" : value.toFixed(digits); // biome-ignore format: one thought

/** @param tell How many are done. */
export async function tableOf(
  { layers, segments, curves }: Measured,
  classId: string,
  recording: string,
  tell: (done: number) => void = () => {},
): Promise<string> {
  const places = layers.places(segments);
  const own = segments.filter((s) => s.label.class_id === classId);
  const attributes = layers.classes.find((c) => c.id === classId)?.attributes ?? [];
  const uppers: { id: string; name: string }[] = [];
  for (let c = layers.above(classId); c; c = layers.above(c.id)) uppers.push(c);
  const lines = [
    [
      ...["recording", "start_s", "end_s", "length_ms", "text"],
      ...attributes.map((a) => a.id),
      ...uppers.map((c) => c.id),
      ...["mean_pitch_hz", "f1_hz", "f2_hz", "f3_hz", "loudness_db"],
    ],
  ];
  for (const [n, segment] of own.entries()) {
    const { start, end, text, label } = segment;
    const found: Reading | undefined = await curves?.over({ start, end });
    const above: string[] = [];
    for (let s = places.above(segment); s; s = places.above(s)) above.push(s.text);
    lines.push([
      ...[recording, (start / 1000).toFixed(3), (end / 1000).toFixed(3), String(end - start), text],
      ...attributes.map((a) => [label.attributes[a.id] ?? ""].flat().join("; ")),
      ...uppers.map((_, i) => above[i] ?? ""),
      ...[rounded(found?.pitch, 1), ...[0, 1, 2].map((k) => rounded(found?.formants[k], 0))],
      rounded(found?.loudness, 1),
    ]);
    if (n % 20 === 19) tell(n + 1);
  }
  return `${lines.map((line) => line.map(quoted).join(",")).join("\n")}\n`;
}
