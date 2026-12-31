/** Makes a label schema from whatever people paste or drop: names, COCO, YOLO, Label Studio, YAML. */
import { http, type Schemas } from "@/api/client";
import type { Modality } from "@/ui";
import {
  addClasses,
  complete,
  type Full,
  idFor,
  type NewName,
  namesIn,
  type Skeleton,
} from "./edits";

export interface Imported {
  schema: Full;
  /** What it was taken for, in words. */
  from: string;
  modality?: Modality;
  /** What was changed or left out. */
  notes: string[];
}

const SMALL = 4_000_000;

/**
 * The text of a file. Of a large COCO file only the categories are read, wherever they stand,
 * because its annotations can fill gigabytes.
 */
export async function textOf(file: File): Promise<string> {
  if (file.size <= SMALL) return file.text();
  const start = '"categories"';
  const reader = file.stream().pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  let at = -1;
  for (;;) {
    const { value, done } = await reader.read();
    if (value) text += value;
    if (at < 0) {
      at = text.search(/"categories"\s*:\s*\[/);
      // Keeps the end, in case the word is cut in two.
      if (at < 0) text = text.slice(-start.length - 200);
      else [text, at] = [text.slice(at), 0];
    }
    const end = at < 0 ? -1 : endOfList(text);
    if (end > 0) {
      void reader.cancel();
      return `{${text.slice(0, end)}}`;
    }
    if (done || (at === 0 && text.length > SMALL))
      throw new Error("This file is too large, and it has no list of categories");
  }
}

/** Where the first list in a text of JSON ends, or -1 when it goes on. */
function endOfList(text: string): number {
  let depth = 0;
  let quoted = false;
  for (let i = text.indexOf("["); i >= 0 && i < text.length; i++) {
    const c = text[i];
    if (c === "\\") i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted && c === "[") depth++;
    else if (!quoted && c === "]" && --depth === 0) return i + 1;
  }
  return -1;
}

const isCode = (text: string): boolean =>
  /^\s*[{[]/.test(text) ||
  /^(classes|questions|relations|names|categories|label_schema)\s*:/m.test(text);

export async function importText(text: string, orgId: string): Promise<Imported | null> {
  if (!text.trim()) return null;
  if (/^\s*</.test(text)) {
    const { data } = await http.POST("/orgs/{org_id}/label-studio-config", {
      params: { path: { org_id: orgId } },
      body: { config: text },
    });
    return {
      schema: complete(data!.label_schema),
      from: "Label Studio configuration",
      modality: data!.modality ?? undefined,
      notes: data!.notes,
    };
  }
  if (isCode(text)) {
    const { data } = await http.POST("/schema-code", { body: { text } });
    if (data!.label_schema) {
      return {
        schema: complete(data!.label_schema),
        from: "Label schema",
        notes: (data!.problems ?? []).map((p) => p.message),
      };
    }
    return fromNames(listed(data!.classes ?? []), "List of classes");
  }
  return fromNames(namesIn(text), "List of classes");
}

function fromNames(names: (NewName & { skeleton?: Skeleton })[], from: string): Imported {
  return { schema: addClasses(complete(null), names, ["bbox"]).schema, from, notes: [] };
}

type Listed = Schemas["ListedClass"][];

/**
 * COCO names parents that are no classes themselves, such as "vehicle". They become headings,
 * unless one stands above everything and so tells nothing apart.
 */
export function listed(classes: Listed): (NewName & { skeleton?: Skeleton })[] {
  const names = new Set(classes.map((c) => c.name));
  const above = classes.map((c) => (c.parent === c.name || c.parent === "none" ? null : c.parent));
  const headings = [...new Set(above.filter((p): p is string => !!p && !names.has(p)))];
  const useful = headings.length > 1 || above.some((p) => p !== headings[0]) ? headings : [];
  const at = new Map<string, number>();
  const found: ReturnType<typeof listed> = [];
  for (const [i, { name, points, edges }] of classes.entries()) {
    const group = above[i];
    if (group && useful.includes(group) && !at.has(group)) {
      at.set(group, found.length);
      found.push({ name: group, kinds: [] });
    }
    const parent = group ? at.get(group) : undefined;
    at.set(name, found.length);
    const taken = new Set<string>();
    const joints = (points ?? []).map((p) => {
      const id = idFor(p, taken);
      taken.add(id);
      return { id, name: p.replaceAll("_", " ") };
    });
    found.push({
      name,
      ...(parent !== undefined && { parent }),
      ...(joints.length && {
        skeleton: {
          points: joints,
          edges: (edges ?? []).flatMap(([a, b]): [string, string][] =>
            joints[a!] && joints[b!] ? [[joints[a!]!.id, joints[b!]!.id]] : [],
          ),
        },
      }),
    });
  }
  return found;
}
