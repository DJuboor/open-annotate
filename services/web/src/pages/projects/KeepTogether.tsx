/** Which items stay together when a project is divided into parts, such as the frames of a video. */
import type { Modality } from "@/ui";
import { Field, Select } from "@/ui";
import { nobodyShares, noteOf, type Shared, sharedInWords } from "./together";

const NOTHING = "nothing";

export function KeepTogether({
  value,
  onChange,
  offered,
  total,
  modality,
}: {
  value: string | null;
  onChange: (by: string | null) => void;
  offered: Shared[];
  /** Items that are divided. */
  total: number;
  modality: Modality;
}) {
  if (!offered.length && !value) return null;
  const isMissing = value && !offered.some((o) => o.by === value);
  return (
    <Field label="Keep together">
      <Select
        value={value ?? NOTHING}
        onChange={(by) => onChange(by === NOTHING ? null : by)}
        options={[
          { value: NOTHING, label: nobodyShares(modality) },
          ...(isMissing ? [{ value, label: sharedInWords(value, modality) }] : []),
          ...offered.map((o) => ({
            value: o.by,
            label: sharedInWords(o.by, modality, o.groups),
            description: noteOf(o, total, modality),
          })),
        ]}
      />
    </Field>
  );
}
