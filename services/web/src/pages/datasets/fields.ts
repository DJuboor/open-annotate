/** The columns that rows of items can have. */
import { createElement, useCallback, useState } from "react";
import { bytes, clock } from "@/lib/format";
import { Ago, MODALITIES } from "@/ui";
import type { Field } from "./Grid";
import { type Facets, type Item, signalOf, wordsOf } from "./words";

const gray = (text: string) => createElement("span", { className: "text-ink-3" }, text);

/** How large something is, in the measure of its kind. */
export function extentOf(item: Item): string {
  if (item.duration_ms != null) return clock(item.duration_ms, 0);
  if (item.page_count) return `${item.page_count} ${item.page_count === 1 ? "page" : "pages"}`;
  const sides = [item.width, item.height, item.modality === "volume" && item.frame_count];
  if (item.width && item.height) return sides.filter(Boolean).join(" × ");
  return "";
}

export function fieldsOf(facets: Facets | undefined): Field[] {
  const metadata = [
    ...(facets?.metadata ?? []).map((f) => ({ name: f.field, isNumber: false })),
    ...(facets?.numbers ?? []).map((f) => ({ name: f.name, isNumber: true })),
  ];
  return [
    {
      id: "kind",
      header: "Kind",
      width: "8rem",
      cell: (i) => gray(MODALITIES[i.modality].name),
    },
    { id: "tags", header: "Tags", width: "minmax(6rem,1fr)", cell: (i) => i.tags.join(", ") },
    ...metadata.map(
      ({ name, isNumber }): Field => ({
        id: `meta:${name}`,
        header: name,
        width: isNumber ? "6rem" : "minmax(6rem,1fr)",
        align: isNumber ? "right" : undefined,
        cell: (i) => wordsOf(i.metadata[name]),
      }),
    ),
    ...(facets?.signals ?? []).map(
      ({ name }): Field => ({
        id: `signal:${name}`,
        header: signalOf(name).name,
        width: "7rem",
        align: "right",
        cell: (i) => (name in i.signals ? signalOf(name).format(i.signals[name]!) : ""),
      }),
    ),
    { id: "extent", header: "Size", width: "7rem", align: "right", cell: extentOf },
    {
      id: "bytes",
      header: "File",
      width: "5rem",
      align: "right",
      cell: (i) => (i.size_bytes == null ? "" : bytes(i.size_bytes)),
    },
    {
      id: "added",
      header: "Added",
      width: "7rem",
      cell: (i) => createElement(Ago, { value: i.created_at }),
    },
  ];
}

/** Which of them somebody wants to see, for each dataset. */
export function useShownFields(datasetId: string, facets: Facets | undefined) {
  const key = `oa-columns-${datasetId}`;
  const [chosen, setChosen] = useState<string[] | null>(() =>
    JSON.parse(localStorage.getItem(key) ?? "null"),
  );
  const shown = chosen ?? [
    ...(facets?.metadata ?? []).slice(0, 2).map((f) => `meta:${f.field}`),
    ...["tags", "extent", "added"],
  ];
  const toggle = useCallback(
    (id: string) => {
      const next = shown.includes(id) ? shown.filter((x) => x !== id) : [...shown, id];
      localStorage.setItem(key, JSON.stringify(next));
      setChosen(next);
    },
    [key, shown],
  );
  return [shown, toggle] as const;
}
