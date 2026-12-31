/** Finds everything in a picture that is like an example: with a model in the browser or on a server. */
import { http } from "@/api/client";
import type { Payloads } from "../../../types";
import {
  type AreaKind,
  boundsOf as boundsOfForm,
  type Form,
  isArea,
  toBox,
  toTurnedBox,
} from "../../convert";
import { knowMask } from "../../draw";
import { type Bounds, type Point, type ShapeData, within } from "../../geometry";
import {
  closeUps,
  type Likeness,
  partsFor,
  type Rated,
  SHOWN as SURE,
  sortOut,
  whollyIn,
} from "./search";
import { type BrowserSegmenter, partOf, type Subject } from "./segmenter";
import type { FinderFiles } from "./worker";

/** Something that may be like the example. It has a form as soon as its outline is known. */
export interface Candidate extends Rated {
  readonly form: { kind: AreaKind; data: ShapeData } | null;
}

export interface Wanted {
  classId: string;
  name: string;
  /** What to look for more of. Without any, the name has to do. */
  examples: Form[];
  /** What is labeled already, with this class and with others. */
  same: Bounds[];
  others: Bounds[];
  kind: AreaKind;
  /** Boxes are turned the way this one is. */
  turned: Payloads["bbox"] | null;
}

export interface Finder {
  /** Gets ready ahead of time, for somebody who used it before. */
  prepare?(): Promise<void>;
  /** Says what it found, the most alike first, and again whenever more outlines are known. */
  find(subject: Subject, wanted: Wanted): AsyncGenerator<Candidate[]>;
}

const boundsOf = ({ x, y, w, h }: Payloads["bbox"]): Bounds => ({
  x0: x,
  y0: y,
  x1: x + w,
  y1: y + h,
});

const middleOf = ({ x0, y0, x1, y1 }: Bounds): Bounds => {
  const [x, y] = [(x0 + x1) / 2, (y0 + y1) / 2];
  return { x0: x, y0: y, x1: x, y1: y };
};

export class BrowserFinder implements Finder {
  constructor(
    private readonly segmenter: BrowserSegmenter,
    private readonly model: FinderFiles,
  ) {}

  prepare(): Promise<void> {
    return this.segmenter.learn(this.model);
  }

  async *find(subject: Subject, wanted: Wanted): AsyncGenerator<Candidate[]> {
    await this.prepare();
    const { kind, turned, name, same, others } = wanted;
    const size = [subject.width, subject.height] as const;
    const examples = wanted.examples.map((e) => boundsOf(toBox(e)));
    const isPlain = kind === "bbox" && !turned;
    const found: Rated[] = [];
    let like: Likeness | null = null;
    let rated: Rated[] = [];
    for (const part of partsFor(examples.at(-1), size, subject.seen?.())) {
      const seen = like ? [] : examples.filter((e) => within(middleOf(e), part));
      const said = await this.segmenter.search(subject, { part, name, examples: seen, like });
      like = said.like;
      found.push(...whollyIn(said.found, part, size));
      rated = sortOut(found, same, others, like ? "example" : "name");
      if (isPlain) yield rated.map((one) => ({ ...one, form: { kind, data: boxOf(one.box) } }));
    }
    if (isPlain) return;
    const candidates: Candidate[] = rated.map((one) => ({ ...one, form: null }));
    yield candidates;
    const boxes = rated.map((r) => r.box);
    for (const { part, of } of closeUps(boxes, size)) {
      const forms = await this.segmenter.outline(subject, {
        part,
        boxes: of.map((i) => boxes[i]!),
        kind: turned ? "polygon" : kind,
      });
      for (const [n, i] of of.entries()) {
        const form = forms[n];
        if (form?.kind === "mask") knowMask(form.data, form.outline);
        if (form)
          candidates[i] = { ...candidates[i]!, form: turned ? turnedLike(form, turned) : form };
      }
      yield [...candidates];
    }
  }
}

/** A connected model that takes examples. When it does not answer, the browser does it. */
export class ServerFinder implements Finder {
  constructor(
    private readonly taskId: string,
    private readonly modelId: string,
    private readonly otherwise: Finder | null,
  ) {}

  async *find(subject: Subject, wanted: Wanted): AsyncGenerator<Candidate[]> {
    const { same, others } = wanted;
    let sure: Candidate[];
    try {
      sure = await this.ask(subject, wanted, wanted.examples.length ? SURE : 0.05);
    } catch (error) {
      if (!this.otherwise) throw error;
      return yield* this.otherwise.find(subject, wanted);
    }
    if (!wanted.examples.length) return yield sortOut(sure, same, others, "name");
    sure = sortOut(sure, same, others, "even");
    yield sure;
    // Outlining takes a while, so what the slider may ask for later comes second.
    const more = (await this.ask(subject, wanted, SURE / 2)).filter((c) => c.score < SURE);
    yield [...sure, ...sortOut(more, [...same, ...sure.map((c) => c.box)], others, "even")];
  }

  private async ask(
    { frame, seen }: Subject,
    { classId, examples, kind }: Wanted,
    least: number,
  ): Promise<Candidate[]> {
    const { data } = await http.POST("/tasks/{task_id}/predict", {
      params: { path: { task_id: this.taskId } },
      body: {
        model_connection_id: this.modelId,
        task: "detect",
        class_ids: [classId],
        kind,
        min_confidence: least,
        prompt: { points: [], examples: examples.map(exampleOf), frame },
        part: seen && partOf(seen()),
      },
    });
    return (data?.annotations ?? []).flatMap(({ kind, data, confidence }) => {
      if (!isArea(kind)) return [];
      const form = { kind, data: data as unknown as ShapeData };
      return [{ box: boundsOfForm(form as Form), score: confidence ?? 1, form }];
    });
  }
}

const exampleOf = ({ kind, data }: Form): Payloads["bbox"] =>
  kind === "bbox" ? (data as Payloads["bbox"]) : toBox({ kind, data } as Form);

const boxOf = ({ x0, y0, x1, y1 }: Bounds): Payloads["bbox"] =>
  toBox({
    kind: "polyline",
    data: {
      points: [
        [x0, y0],
        [x1, y1],
      ],
    },
  });

function turnedLike(form: Form, like: Payloads["bbox"]): Candidate["form"] {
  const { rings } = form.data as Payloads["polygon"];
  return { kind: "bbox", data: toTurnedBox(rings.flat() as Point[], like) };
}
