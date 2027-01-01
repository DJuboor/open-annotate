import type { Schemas } from "@/api/client";

export type ObjectClass = Schemas["ObjectClass"];

const KINDS: string[] = ["bbox", "polygon", "mask"];

/** The classes whose objects can be checked one by one: whatever has an outline in a picture. */
export const checkable = ({
  modality,
  label_schema,
}: Partial<Pick<Schemas["ProjectDetail"], "modality" | "label_schema">>): ObjectClass[] =>
  modality === "image"
    ? (label_schema?.classes ?? []).filter((c) => c.kinds?.some((k) => KINDS.includes(k)))
    : [];
