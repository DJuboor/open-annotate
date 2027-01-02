/** The exact numbers of a box, to read and to type. */
import { useId, useState } from "react";
import { plural } from "@/lib/format";
import { Input } from "@/ui";
import { useEditor } from "../context";
import type { Label, Payloads } from "../types";
import { fromData, SMALLEST, toData } from "./cuboid";
import type { Viewer } from "./viewer";

type Cuboid = Payloads["cuboid"];
type Part = keyof Cuboid;

const ROWS: { part: Part; unit: string; digits: number; fields: [string, number][] }[] = [
  {
    part: "size",
    unit: "m",
    digits: 2,
    fields: [
      ["Length", 0],
      ["Width", 1],
      ["Height", 2],
    ],
  },
  {
    part: "center",
    unit: "m",
    digits: 2,
    fields: [
      ["X", 0],
      ["Y", 1],
      ["Z", 2],
    ],
  },
  {
    part: "rotation",
    unit: "°",
    digits: 1,
    fields: [
      ["Heading", 2],
      ["Pitch", 1],
      ["Roll", 0],
    ],
  },
];

export function Measures({ viewer, label }: { viewer: Viewer; label: Label }) {
  const readOnly = useEditor((s) => s.readOnly);
  const box = viewer.boxOf(label);
  if (!box) return null;
  const { offset } = viewer.cloud;
  const data = toData(box, offset);
  const far = viewer.farOf(label);

  const set = (part: Part, index: number, value: number) => {
    if (part === "size" && value < SMALLEST) return;
    const next = data[part]!.with(index, value) as [number, number, number];
    const edits = new Map([[label.id, fromData({ ...data, [part]: next }, offset)]]);
    viewer.apply(edits, `${label.id}:${part}:${index}`);
  };
  return (
    <div className="space-y-2">
      {ROWS.map(({ part, unit, digits, fields }) => (
        <div key={part} className="grid grid-cols-3 gap-2">
          {fields.map(([name, index]) => (
            <NumberField
              key={name}
              name={name}
              unit={unit}
              digits={digits}
              value={data[part]![index]!}
              disabled={readOnly}
              onChange={(value) => set(part, index, value)}
            />
          ))}
        </div>
      ))}
      <p className="num text-caption text-ink-3">
        {plural(viewer.pointsIn(label), "point")}
        {far !== null && `, ${far.toFixed(1)} m away`}
      </p>
    </div>
  );
}

function NumberField({
  name,
  unit,
  digits,
  value,
  disabled,
  onChange,
}: {
  name: string;
  unit: string;
  digits: number;
  value: number;
  disabled: boolean;
  onChange: (value: number) => void;
}) {
  // What is being typed, such as "4.", is not always a number yet.
  const id = useId();
  const [typed, setTyped] = useState<string | null>(null);
  return (
    <div className="min-w-0 text-caption text-ink-3">
      <label htmlFor={id}>
        {name}, {unit}
      </label>
      <Input
        id={id}
        size="xs"
        type="number"
        step={digits === 1 ? 1 : 0.05}
        value={typed ?? value.toFixed(digits).replace(/^-(0\.?0*)$/, "$1")}
        disabled={disabled}
        onChange={(e) => {
          setTyped(e.target.value);
          if (Number.isFinite(e.target.valueAsNumber)) onChange(e.target.valueAsNumber);
        }}
        onBlur={() => setTyped(null)}
        onKeyDown={(e) => (e.key === "Enter" || e.key === "Escape") && e.currentTarget.blur()}
        className="num mt-0.5 px-1.5 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
      />
    </div>
  );
}
