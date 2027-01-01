/**
 * Having a model read the page that is open: first the blocks and how they follow each other, which
 * takes a moment, and then, a few at a time, what is written in those that have no text yet. Tables
 * have the rows and columns that the browser proposes until the model has read them, also those
 * that somebody draws.
 */
import { useEffect, useRef, useState } from "react";
import { http, type Schemas } from "@/api/client";
import { plural } from "@/lib/format";
import { messageOf } from "@/ui";
import { useClasses, useEditor, useSession } from "../context";
import type { Finder } from "../panels/FindAll";
import { useModels } from "../panels/Suggestions";
import { placeTaken } from "../panels/suggest";
import { isBlank } from "../table/grid";
import { isSuggestion, type Label, type Labels, newId } from "../types";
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

export interface PageReader {
  /** Takes the open page apart. Null without such a model, or where nobody labels what it finds. */
  finder: Finder | null;
  /** Labels that a model is reading now. */
  reading: ReadonlySet<string>;
  /** Reads what is in one label again. Null without a model that can. */
  again: (label: Label) => (() => void) | null;
  /** Reads a table that somebody has just drawn. */
  readDrawn: (id: string) => void;
}

export function usePageReader(viewer: Viewer | null): PageReader {
  const session = useSession();
  const models = useModels();
  const classes = useClasses();
  const { task, block_roles: roles, label_schema: schema } = useEditor((s) => s.workspace);
  const [doing, setDoing] = useState<
    { done: number; of: number; what: "text" | "table" | "block" } | "looking" | null
  >(null);
  const [reading, setReading] = useState<ReadonlySet<string>>(new Set());
  const [message, setMessage] = useState<Finder["message"]>(null);
  const asking = useRef<AbortController | null>(null);
  /** Tables that were drawn while a model read something else, as they were then. */
  const waiting = useRef<Label[]>([]);
  useEffect(() => () => asking.current?.abort(), []);

  const finder = ableTo(models, "layout");
  const reader = ableTo(models, "read");
  const readsTables = !!reader?.capabilities.some(
    (c) => c.task === "read" && c.kinds?.includes("table"),
  );
  const isAboutPages = Object.keys(roles ?? {}).length > 0;
  const hasTables = !!schema.classes?.some((c) => c.kinds.includes("table"));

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
  /** Whether the model can read what is in a label. It does not read tables that are turned. */
  const canRead = (label: Label): boolean =>
    label.kind === "table" ? readsTables && !label.data.r : !!reader && !!fieldOf(label);
  const textOf = (id: string): string => {
    const label = session.state.labels.get(id);
    const field = label && fieldOf(label);
    return String((field && label.attributes[field.id]) ?? "");
  };

  /** Has what is in labels read. What somebody typed or changed meanwhile stays. */
  const readTexts = async (wanted: readonly Label[], signal: AbortSignal, again = false) => {
    const all = wanted.filter(canRead);
    if (!reader || !all.length) return;
    // A table takes as long as many texts, so they come last and one by one.
    const isTable = (l: Label) => l.kind === "table";
    const [texts, tables] = [all.filter((l) => !isTable(l)), all.filter(isTable)];
    const parts: Label[][] = [];
    for (let at = 0; at < texts.length; at += TOGETHER) parts.push(texts.slice(at, at + TOGETHER));
    parts.push(...tables.map((l) => [l]));
    setReading(new Set(all.map((l) => l.id)));
    let done = 0;
    const what = tables.length === all.length ? "table" : tables.length ? "block" : "text";
    setDoing({ done, of: all.length, what });
    for (const part of parts) {
      const some = part.flatMap((l) => {
        const now = session.state.labels.get(l.id);
        return now && (!isTable(l) || now.data === l.data) ? [now] : [];
      });
      const boxes = some.map((l) => {
        const { x0, y0, x1, y1 } = boundsOf(l)!;
        const { id, class_id } = l;
        const kind = isTable(l) ? ("table" as const) : ("bbox" as const);
        return { id, kind, class_id, page: pageOf(l), x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
      });
      const before = new Map(some.map((l) => [l.id, l.data]));
      const model = { model_connection_id: reader.id, task: "read" as const };
      const answer = boxes.length ? await ask({ ...model, boxes }, signal) : [];
      if (signal.aborted) return;
      session.change((draft) => {
        for (const read of answer) {
          const label = draft.get(read.id);
          if (!label) continue;
          const confidence = label.source === "model" ? read.confidence : label.confidence;
          if (label.kind === "table") {
            if (read.kind !== "table" || label.data !== before.get(label.id)) continue;
            const { row_lines, column_lines, cells } = read.data;
            const data = { ...label.data, row_lines, column_lines, cells };
            draft.put({ ...label, data, confidence }, true);
            continue;
          }
          const field = fieldOf(label);
          if (!field || (label.attributes[field.id] && !again)) continue;
          draft.put(
            {
              ...label,
              class_id: label.edited ? label.class_id : read.class_id,
              attributes: { ...label.attributes, ...read.attributes },
              confidence,
            } as Label,
            true,
          );
        }
      });
      done += part.length;
      setDoing({ done, of: all.length, what });
      setReading((before) => new Set([...before].filter((id) => !part.some((l) => l.id === id))));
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
        if (waiting.current.length && !controller.signal.aborted)
          void during((next) => readTexts(waiting.current.splice(0), next));
      }
    }
  };

  const readPage = async (viewer: Viewer, finder: Model, signal: AbortSignal) => {
    const { page } = viewer;
    setDoing("looking");
    if (viewer.words && !viewer.words.length) void findWords(viewer, task.id).catch(() => {});
    const model = { model_connection_id: finder.id, task: "layout" as const };
    const found = await ask(model, signal, page);
    if (signal.aborted) return;
    const { added: blocks, order, links } = fresh(found, session.state.labels);
    const added = blocks.map((l) => (l.kind === "table" ? viewer.filled(l) : l));
    if (added.length) session.change((draft) => place(draft, { added, order, links }, page));
    else {
      const what = isAboutPages ? "block" : "table";
      const text = order.length
        ? `Every ${what} it found is labeled already.`
        : isAboutPages
          ? "It found nothing."
          : "It found no table on this page.";
      setMessage({ tone: "info", text });
    }
    // Also what somebody drew before, as long as nothing is written there.
    const isNew = new Set(added.map((l) => l.id));
    const empty = order.flatMap((id): Label[] => {
      const label = session.state.labels.get(id);
      if (label?.kind === "table") return isNew.has(id) || isBlank(label.data) ? [label] : [];
      const field = label && fieldOf(label);
      return field && !label.attributes[field.id] ? [label] : [];
    });
    await readTexts(empty, signal);
    if (!signal.aborted) joinOver(page);
  };
  const place = (
    draft: Parameters<Parameters<typeof session.change>[0]>[0],
    { added, order, links }: ReturnType<typeof fresh>,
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
  const joinOver = (page: number) => {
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
    finder:
      viewer && finder && (isAboutPages || hasTables)
        ? {
            name: isAboutPages ? "Read this page" : "Find the tables of this page",
            about: isAboutPages
              ? reader
                ? "Finds the blocks of the page, their order, and what is written in them."
                : "Finds the blocks of the page and their order. Text comes from the file, where it has some."
              : readsTables
                ? "Finds the tables of the page, with their rows, columns and what each cell says."
                : "Finds the tables of the page. Rows and columns come from its words, where it has some.",
            doing:
              doing && doing !== "looking"
                ? `Reading ${plural(doing.of, doing.what)}`
                : `Finding the ${isAboutPages ? "blocks" : "tables"} of the page`,
            limits: "You can go on labeling while it looks",
            unknown: [],
            looks: null,
            seconds: null,
            progress: doing && doing !== "looking" ? doing.done / doing.of : doing ? 0 : null,
            isBusy: doing !== null,
            message: suggested && message?.tone === "info" ? null : message,
            run: () => void during((signal) => readPage(viewer, finder, signal)),
            stop: () => {
              waiting.current = [];
              asking.current?.abort();
            },
          }
        : null,
    reading,
    again: (label) =>
      canRead(label) ? () => void during((s) => readTexts([label], s, true)) : null,
    readDrawn: (id) => {
      const label = session.state.labels.get(id);
      if (!label || !canRead(label)) return;
      waiting.current.push(label);
      if (!asking.current) void during((signal) => readTexts(waiting.current.splice(0), signal));
    },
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
