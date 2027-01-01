/**
 * Having a model read the page that is open: first the blocks and how they follow each other, which
 * takes a moment, and then, a few at a time, what is written in those that have no text yet.
 */
import { useEffect, useRef, useState } from "react";
import { http, type Schemas } from "@/api/client";
import { plural } from "@/lib/format";
import { messageOf } from "@/ui";
import { useClasses, useEditor, useSession } from "../context";
import type { Finder } from "../panels/FindAll";
import { useModels } from "../panels/Suggestions";
import { placeTaken } from "../panels/suggest";
import { isSuggestion, type Label, type LabelSchema, type Labels, newId } from "../types";
import { boundsOf, pageOf } from "./layout";
import { follow, linksOf, orderRelation, stepsOf } from "./order";
import type { FoundWord } from "./pages";
import type { Viewer } from "./viewer";
import { textFieldOf } from "./viewer";

// A paragraph goes on around these.
const BETWEEN = new Set(["table", "picture", "caption", "footnote", "aside"]);
const TOGETHER = 4; // blocks that are read at once, so that texts come soon and keep coming

type Link = Extract<Label, { kind: "relation" }>;
type Model = Schemas["ModelOut"];

const ableTo = (models: readonly Model[], task: Schemas["Capability"]["task"]): Model | undefined =>
  models.find((m) =>
    m.capabilities.some((c) => c.task === task && c.modalities.includes("document")),
  );

/** What is new on a page, and the blocks in the order in which they are read. */
export function fresh(
  found: readonly Label[],
  labels: Labels,
): { added: Label[]; order: string[]; links: Link[] } {
  // A block that somebody has labeled already stays as it is, and keeps its place in the order.
  const known = new Map<string, string>();
  const added: Label[] = [];
  for (const block of found) {
    if (block.kind === "relation") continue;
    const same = placeTaken(block, labels.values());
    known.set(block.id, same?.id ?? block.id);
    if (!same) added.push({ ...block, source: "model", edited: false });
  }
  const isNew = new Set(added.map((l) => l.id));
  const links = found.flatMap((l) => {
    if (l.kind !== "relation") return [];
    const [source, target] = [known.get(l.data.source), known.get(l.data.target)];
    if (!source || !target || source === target || !(isNew.has(source) || isNew.has(target)))
      return [];
    return [{ ...l, data: { source, target }, source: "model", edited: false } as Link];
  });
  return { added, links, order: [...known.values()] };
}

/** The last block in the order before a page, and the first after it. */
export function around(labels: Labels, type: string, page: number) {
  const steps = stepsOf(linksOf(labels.values(), type));
  const placed = [...labels.values()].filter((l) => steps.has(l.id));
  const ends = (on: Label[], pick: (a: Label, b: Label) => boolean) =>
    on.reduce<Label | undefined>((best, l) => (!best || pick(l, best) ? l : best), undefined);
  const stepOf = (l: Label) => steps.get(l.id)!;
  return {
    before: ends(
      placed.filter((l) => pageOf(l) < page),
      (a, b) => pageOf(a) > pageOf(b) || (pageOf(a) === pageOf(b) && stepOf(a) > stepOf(b)),
    )?.id,
    after: ends(
      placed.filter((l) => pageOf(l) > page),
      (a, b) => pageOf(a) < pageOf(b) || (pageOf(a) === pageOf(b) && stepOf(a) < stepOf(b)),
    )?.id,
  };
}

/** Whether a paragraph goes on from one block to the next: the same rule as over_pages in reading.py. */
export const goesOn = (before: string, after: string): boolean =>
  !!before.trim() && !/[.!?:;][^\p{L}\p{N}]*$/u.test(before) && /^\s*\p{Ll}/u.test(after);

export interface PageReader extends Finder {
  /** Labels whose text a model is reading now. */
  reading: ReadonlySet<string>;
  /** Reads what is in one label again. Null without a model that can. */
  readAgain: ((label: Label) => void) | null;
}

/** null where no connected model can do it, or the project is not about the blocks of pages. */
export function usePageReader(viewer: Viewer | null): PageReader | null {
  const session = useSession();
  const models = useModels();
  const classes = useClasses();
  const { task, block_roles: roles } = useEditor((s) => s.workspace);
  const [doing, setDoing] = useState<{ done: number; of: number } | "looking" | null>(null);
  const [reading, setReading] = useState<ReadonlySet<string>>(new Set());
  const [message, setMessage] = useState<Finder["message"]>(null);
  const asking = useRef<AbortController | null>(null);
  useEffect(() => () => asking.current?.abort(), []);

  const finder = ableTo(models, "layout");
  const reader = ableTo(models, "read");
  if (!viewer || !finder || !Object.keys(roles ?? {}).length) return null;

  const params = { path: { task_id: task.id } };
  const ask = async (body: Omit<Schemas["PredictIn"], "prompt">, signal: AbortSignal, page = 0) => {
    const { data } = await http.POST("/tasks/{task_id}/predict", {
      params,
      body: { ...body, prompt: { points: [], page } } as Schemas["PredictIn"],
      signal,
    });
    return data!.annotations as unknown as Label[];
  };
  const fieldOf = (label: Label) => textFieldOf(classes.get(label.class_id), label);
  const textOf = (id: string): string => {
    const label = session.state.labels.get(id);
    const field = label && fieldOf(label);
    return String((field && label.attributes[field.id]) ?? "");
  };

  /** Has the texts of labels read. What somebody typed meanwhile stays. */
  const readTexts = async (labels: readonly Label[], signal: AbortSignal, again = false) => {
    if (!reader || !labels.length) return;
    setReading(new Set(labels.map((l) => l.id)));
    let done = 0;
    setDoing({ done, of: labels.length });
    for (let at = 0; at < labels.length; at += TOGETHER) {
      const some = labels.slice(at, at + TOGETHER).flatMap((l) => {
        const now = session.state.labels.get(l.id);
        return now ? [now] : [];
      });
      const boxes = some.map((l) => {
        const { x0, y0, x1, y1 } = boundsOf(l)!;
        const { id, class_id } = l;
        return { id, class_id, page: pageOf(l), x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
      });
      const model = { model_connection_id: reader.id, task: "read" as const };
      const answer = boxes.length ? await ask({ ...model, boxes }, signal) : [];
      if (signal.aborted) return;
      session.change((draft) => {
        for (const read of answer) {
          const label = draft.get(read.id);
          const field = label && fieldOf(label);
          if (!label || !field || (label.attributes[field.id] && !again)) continue;
          draft.put(
            {
              ...label,
              class_id: label.edited ? label.class_id : read.class_id,
              attributes: { ...label.attributes, ...read.attributes },
              confidence: label.source === "model" ? read.confidence : label.confidence,
            } as Label,
            true,
          );
        }
      });
      done += some.length;
      setDoing({ done, of: labels.length });
      setReading((before) => new Set([...before].filter((id) => !some.some((l) => l.id === id))));
    }
  };

  const during = async (work: (signal: AbortSignal) => Promise<void>) => {
    if (asking.current) return;
    const controller = new AbortController();
    asking.current = controller;
    setMessage(null);
    try {
      await work(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) setMessage({ tone: "bad", text: messageOf(error) });
    } finally {
      if (asking.current === controller) {
        asking.current = null;
        setDoing(null);
        setReading(new Set());
      }
    }
  };

  const readPage = async (signal: AbortSignal) => {
    const { page } = viewer;
    const schema = session.state.workspace.label_schema;
    setDoing("looking");
    if (viewer.words && !viewer.words.length) void findWords(viewer, task.id).catch(() => {});
    const model = { model_connection_id: finder.id, task: "layout" as const };
    const found = await ask(model, signal, page);
    if (signal.aborted) return;
    const { added, order, links } = fresh(found, session.state.labels);
    if (added.length)
      session.change((draft) => place(draft, { added, order, links }, schema, page));
    else {
      const text = order.length ? "Every block it found is labeled already." : "It found nothing.";
      setMessage({ tone: "info", text });
    }
    // Also what somebody drew before, as long as nothing is written there.
    const empty = order.flatMap((id) => {
      const label = session.state.labels.get(id);
      const field = label && fieldOf(label);
      return field && !label.attributes[field.id] ? [label] : [];
    });
    await readTexts(empty, signal);
    if (!signal.aborted) joinOver(page, schema);
  };
  const place = (
    draft: Parameters<Parameters<typeof session.change>[0]>[0],
    { added, order, links }: ReturnType<typeof fresh>,
    schema: LabelSchema,
    page: number,
  ) => {
    const { labels } = session.state;
    const type = orderRelation(schema);
    for (const label of added) draft.put(label);
    for (const link of links) if (link.class_id !== type?.id) draft.put(link);
    if (!type) return;
    const isNew = new Set(added.map((l) => l.id));
    const inOrder = chainOf(links, type.id) ?? order;
    const near = around(labels, type.id, page);
    const all = [near.before, ...inOrder, near.after];
    for (const [i, id] of all.entries()) {
      const next = all[i + 1];
      if (id && next && (isNew.has(id) || isNew.has(next)))
        follow(draft, labels, type.id, id, next, "model");
    }
  };
  /** A paragraph that ends on the next page is one with its end. */
  const joinOver = (page: number, schema: LabelSchema) => {
    const same = schema.relations?.find((r) => r.means === "same");
    const type = orderRelation(schema);
    if (!same || !type) return;
    const { labels } = session.state;
    const steps = stepsOf(linksOf(labels.values(), type.id));
    const running = [...labels.values()]
      .filter((l) => steps.has(l.id) && !BETWEEN.has(roles?.[l.class_id] ?? "aside"))
      .sort((a, b) => pageOf(a) - pageOf(b) || steps.get(a.id)! - steps.get(b.id)!);
    const isText = (label: Label) => roles?.[label.class_id] === "text";
    const over = running.flatMap((to, n) => {
      const from = running[n - 1];
      if (!from || pageOf(from) === pageOf(to) || ![pageOf(from), pageOf(to)].includes(page))
        return [];
      const goes = isText(from) && isText(to) && goesOn(textOf(from.id), textOf(to.id));
      return goes ? [{ source: from.id, target: to.id }] : [];
    });
    const joined = linksOf(labels.values(), same.id);
    const missing = over.filter(({ target }) => !joined.some((l) => l.data.target === target));
    if (!missing.length) return;
    const link = { kind: "relation", class_id: same.id, attributes: {}, source: "model" } as const;
    session.change((draft) => {
      for (const data of missing) draft.put({ ...link, id: newId(), data } as Label);
    });
  };

  const suggested = [...session.state.labels.values()].some(isSuggestion);
  return {
    name: "Read this page",
    about: reader
      ? "Finds the blocks of the page, their order, and what is written in them."
      : "Finds the blocks of the page and their order. Text comes from the file, where it has some.",
    doing:
      doing && doing !== "looking"
        ? `Reading ${plural(doing.of, "text")}`
        : "Finding the blocks of the page",
    limits: "You can go on labeling while it looks",
    unknown: [],
    looks: null,
    seconds: null,
    progress: doing && doing !== "looking" ? doing.done / doing.of : doing ? 0 : null,
    isBusy: doing !== null,
    message: suggested && message?.tone === "info" ? null : message,
    run: () => void during(readPage),
    stop: () => asking.current?.abort(),
    reading,
    readAgain: reader ? (label) => void during((s) => readTexts([label], s, true)) : null,
  };
}

/** The blocks along their links, when those make one chain. */
function chainOf(links: readonly Link[], type: string): string[] | null {
  const steps = stepsOf(links.filter((l) => l.class_id === type));
  const order = [...steps.keys()];
  return steps.size && new Set(steps.values()).size === steps.size ? order : null;
}

/** Whether a connected model can find the words of a scan. */
export const useWordFinder = (): boolean => !!ableTo(useModels(), "ocr");

/** Finds the words of a scanned page, so that boxes close in on them and take what they say. */
export async function findWords(viewer: Viewer, taskId: string): Promise<number> {
  const { page } = viewer;
  const { data } = await http.POST("/tasks/{task_id}/pages/{page}/words", {
    params: { path: { task_id: taskId, page } },
  });
  await viewer.pages.give(page, data as unknown as FoundWord[]);
  return data!.length;
}
