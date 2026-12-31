/**
 * Labels as the export writes them, for showing them while somebody works. The server does this in
 * openannotate_server/formats; exports.test.ts compares the two.
 */

import { boundsOf, type Form } from "@/editor/canvas/convert";
import { areaOfRing, corners } from "@/editor/canvas/geometry";
import { measure } from "@/editor/canvas/mask";
import type { Label, Payloads, Workspace } from "@/editor/types";
import { isTrack } from "@/editor/types";
import { shapeAt } from "@/editor/video/tracks";
import type { KindId, Row } from "../kinds";

type Answers = Map<string, { value: unknown; note?: string | null }>;
type Message = { role: string; content: string };

const short = (n: number) => Math.round(n * 1000) / 1000;
/** JSON with the spaces that Python writes. */
export function json(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(json).join(", ")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${JSON.stringify(k)}: ${json(v)}`)
      .join(", ")}}`;
  return JSON.stringify(value ?? null);
}

/** What the labels of a task look like in the format of its tab, one row for each. */
export function exported(kind: KindId, workspace: Workspace, labels: Label[]): Row[] {
  switch (kind) {
    case "outline":
      return each(workspace, labels, (label, n) => coco(workspace, label, n));
    case "text":
      return each(workspace, labels, (label) => entity(workspace, labels, label));
    case "video":
      return each(workspace, labels, (label, n) => mot(workspace, label, n));
    case "voice":
      return each(workspace, labels.toSorted(byTime), (label) => cue(workspace, label));
    case "beat":
      return each(workspace, labels.toSorted(byTime), (label) => event(workspace, label));
    case "organ":
      return each(workspace, labels, (label) => voxels(workspace, label));
    case "cloud":
      return each(workspace, labels, (label) => kitti(workspace, label));
    case "compare":
      return whole(preference(workspace, answersIn(labels)));
    case "rubric":
      return whole(grades(workspace, answersIn(labels)));
    case "agent":
    case "invoice":
      return each(workspace, labels, ({ class_id, kind, data, attributes, source }) =>
        json({ class_id, kind, data, attributes, source }),
      );
  }
}

const whole = (row: object | null): Row[] =>
  row ? [{ id: "row", text: json(row), color: null }] : [];

function each(
  { label_schema: { classes, relations } }: Workspace,
  labels: Label[],
  write: (label: Label, n: number) => string | null,
): Row[] {
  const colors = new Map([...(classes ?? []), ...(relations ?? [])].map((c) => [c.id, c.color]));
  return labels.flatMap((label, i) => {
    const text = write(label, i + 1);
    return text ? [{ id: label.id, text, color: colors.get(label.class_id) ?? null }] : [];
  });
}

const nameOf = ({ label_schema: { classes, relations } }: Workspace, id: string): string =>
  [...(classes ?? []), ...(relations ?? [])].find((c) => c.id === id)?.name ?? id;
const numberOf = ({ label_schema: { classes } }: Workspace, id: string): number =>
  (classes ?? []).findIndex((c) => c.id === id) + 1;

// --- Pictures ------------------------------------------------------------------------------------

function coco(workspace: Workspace, label: Label, n: number): string | null {
  const { kind, data } = label;
  if (kind !== "bbox" && kind !== "polygon" && kind !== "mask") return null;
  const { x0, y0, x1, y1 } = boundsOf({ kind, data } as Form);
  const bbox = [short(x0), short(y0), short(x1 - x0), short(y1 - y0)];
  let segmentation: unknown = [];
  let rotated: number[] | undefined;
  let area = bbox[2]! * bbox[3]!;
  if (kind === "bbox") {
    const box = data as Payloads["bbox"];
    area = box.w * box.h;
    if (box.r) {
      segmentation = [corners(box).flat().map(short)];
      rotated = [box.x + box.w / 2, box.y + box.h / 2, box.w, box.h, box.r].map(short);
    }
  } else if (kind === "polygon") {
    const { rings } = data as Payloads["polygon"];
    area = rings.reduce((sum, ring) => sum + areaOfRing(ring as [number, number][]), 0);
    segmentation = rings.map((ring) => ring.flat().map(short));
  } else {
    const { size, counts } = data as Payloads["mask"];
    area = measure(data as Payloads["mask"]).area;
    segmentation = { size, counts };
  }
  const shape = { segmentation, area: short(area), bbox };
  const has = Object.keys(label.attributes).length > 0;
  return json({
    id: n,
    image_id: 1,
    category_id: numberOf(workspace, label.class_id),
    ...shape,
    iscrowd: 0,
    rotated_bbox: rotated,
    ...(has && { attributes: label.attributes }),
    ...(label.confidence != null && { score: label.confidence }),
  });
}

/** Which number the voxels of a class have in the files of an export. */
const voxels = (workspace: Workspace, { class_id }: Label): string =>
  `${json(nameOf(workspace, class_id))}: ${numberOf(workspace, class_id)}`;

const trimmed = (n: number) => String(Number(n.toFixed(2)));

function mot(workspace: Workspace, { class_id, data }: Label, n: number): string | null {
  if (!isTrack(data)) return null;
  const last = data.end_frame ?? (workspace.item.frame_count ?? 1) - 1;
  const lines: string[] = [];
  for (let frame = data.keyframes[0]!.frame; frame <= last; frame++) {
    const box = shapeAt(data, frame) as Payloads["bbox"] | null;
    if (!box) continue;
    const place = [box.x + 1, box.y + 1, box.w, box.h].map(trimmed);
    lines.push([frame + 1, n, ...place, 1, numberOf(workspace, class_id), 1].join(","));
  }
  return lines.join("\n");
}

function kitti(workspace: Workspace, { class_id, kind, data }: Label): string | null {
  if (kind !== "cuboid") return null;
  const { center, size, rotation } = data as Payloads["cuboid"];
  const [x, y, z] = center as number[] as [number, number, number];
  const [length, width, height] = size as number[] as [number, number, number];
  const half = (angle: number) => angle - 2 * Math.PI * Math.round(angle / (2 * Math.PI));
  const turn = half(-((rotation?.[2] ?? 0) * Math.PI) / 180 - Math.PI / 2);
  const alpha = half(turn - Math.atan2(-y, x));
  const numbers = [alpha, 0, 0, 0, 0, height, width, length, -y, height / 2 - z, x, turn];
  const name = nameOf(workspace, class_id).split(/\s+/).join("_");
  return `${name} 0.00 3 ${numbers.map((v) => v.toFixed(2)).join(" ")}`;
}

// --- Words and voices ----------------------------------------------------------------------------

function entity({ item, ...workspace }: Workspace, all: Label[], label: Label): string | null {
  const name = nameOf(workspace as Workspace, label.class_id);
  const spans = all.filter((l) => l.kind === "span").toSorted(byPlace);
  if (label.kind === "relation") {
    const at = (id: string) => spans.findIndex((s) => s.id === id);
    const { source, target } = label.data;
    return json({ source: at(source), target: at(target), label: name });
  }
  if (label.kind !== "span") return null;
  const { start, end } = label.data;
  // Offsets count characters as people see them, not the halves that JavaScript counts.
  const text = [...String(item.content?.text ?? "")].slice(start, end).join("");
  return json({ start, end, label: name, text });
}

const byPlace = (a: Label, b: Label) =>
  a.kind === "span" && b.kind === "span"
    ? a.data.start - b.data.start || b.data.end - a.data.end
    : 0;
const byTime = (a: Label, b: Label) =>
  a.kind === "segment" && b.kind === "segment"
    ? a.data.start_ms - b.data.start_ms || a.data.end_ms - b.data.end_ms
    : 0;

function cue(workspace: Workspace, label: Label): string | null {
  if (label.kind !== "segment") return null;
  const { start_ms, end_ms, text } = label.data;
  const clock = (ms: number) => new Date(ms).toISOString().slice(11, 23);
  const plain = (s: string) =>
    s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const name = plain(nameOf(workspace, label.class_id));
  const lines = (text ?? "").split(/\r?\n/).flatMap((line) => line.trim() || []);
  return `${clock(start_ms)} --> ${clock(end_ms)}\n<v ${name}>${plain(lines.join("\n")) || name}`;
}

/** A row of the table of events. Its times are in the unit of the recording: seconds in an ECG. */
function event(workspace: Workspace, label: Label): string | null {
  if (label.kind !== "segment") return null;
  const { start_ms, end_ms, channels, text } = label.data;
  const [start, end] = [start_ms, end_ms].map((ms) => Number((ms / 1000).toFixed(6)));
  const name = nameOf(workspace, label.class_id);
  return [workspace.item.key, (channels ?? []).join(";"), name, start, end, text].join(",");
}

// --- Answers -------------------------------------------------------------------------------------

const answersIn = (labels: Label[]): Answers =>
  new Map(
    labels.flatMap((l) =>
      l.kind === "answer" ? [[`${l.class_id} ${l.data.target ?? ""}`, l.data] as const] : [],
    ),
  );

const LETTERS = "ABCDEFGH";
type Chat = { messages: Message[]; responses?: { id: string; content?: string }[] };
const said = (content?: string) => [{ role: "assistant", content: content ?? "" }];
const promptOf = (chat: Chat) => chat.messages.map(({ role, content }) => ({ role, content }));

function preference(workspace: Workspace, answers: Answers): object | null {
  const question = workspace.label_schema.questions?.find((q) => q.type === "preference");
  const chat = workspace.item.content as unknown as Chat;
  const [first, second] = chat.responses ?? [];
  const answer = question && answers.get(`${question.id} `);
  const value = Number(answer?.value ?? 0);
  if (!question || !first || !second || !value) return null; // a tie teaches nothing
  const [better, worse] = value < 0 ? [first, second] : [second, first];
  const letter = (id: string) => LETTERS[workspace.response_order.indexOf(id)];
  return {
    prompt: promptOf(chat),
    chosen: said(better.content),
    rejected: said(worse.content),
    strength: Math.abs(value),
    source: "preference",
    question: question.id,
    reason: answer?.note ?? null,
    chosen_id: better.id,
    rejected_id: worse.id,
    chosen_letter: letter(better.id),
    rejected_letter: letter(worse.id),
  };
}

function grades(workspace: Workspace, answers: Answers): object | null {
  const chat = workspace.item.content as unknown as Chat;
  const response = chat.responses?.[0];
  if (!response) return null;
  const criteria = (workspace.label_schema.questions ?? [])
    .filter((q) => q.scope === "response")
    .map((q) => {
      const answer = answers.get(`${q.id} responses/${response.id}`);
      const weight = q.weight ?? 1;
      const yes = typeof answer?.value === "boolean" ? Number(answer.value) : null;
      return {
        id: q.id,
        title: q.title,
        group: q.group ?? null,
        type: q.type,
        weight,
        answer: answer ? String(answer.value) : null,
        score: yes === null ? null : weight < 0 ? 1 - yes : yes,
        reason: answer?.note ?? null,
      };
    });
  if (criteria.every((c) => c.answer === null)) return null;
  const average = (some: typeof criteria) => {
    const scored = some.filter((c) => c.score !== null);
    const total = scored.reduce((sum, c) => sum + Math.abs(c.weight), 0);
    const sum = scored.reduce((sum, c) => sum + Math.abs(c.weight) * c.score!, 0);
    return total ? Number((sum / total).toFixed(6)) : null;
  };
  const groups = [...new Set(criteria.map((c) => c.group))].map((group) => {
    const members = criteria.filter((c) => c.group === group);
    const answered = members.filter((c) => c.answer !== null).length;
    return { group, score: average(members), answered, criteria: members.length };
  });
  return {
    score: average(criteria),
    scores: groups,
    criteria,
    prompt: promptOf(chat),
    response: said(response.content),
    response_id: response.id,
  };
}
