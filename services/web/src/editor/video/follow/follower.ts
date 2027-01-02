/**
 * Keeps what people draw in a video on its object. It hears of every step that somebody makes, sees
 * from which frames an object has to be followed because of it, and puts what was found into the
 * same track. What it puts there belongs to that step: see `goOn` of the session.
 */
import { createStore } from "zustand/vanilla";
import { toastError } from "@/ui";
import type { Form } from "../../canvas/convert";
import type { BrowserSegmenter } from "../../canvas/tools/smart/segmenter";
import type { EditorSession, Step } from "../../session";
import type { Label, LabelProblem, Track } from "../../types";
import { asTrack, type Here, type TrackLabel } from "../acts";
import { correctionsOf } from "../corrections";
import type { Player } from "../player";
import { shapeAt } from "../tracks";
import type { Engine } from "./engine";
import { type AreaKind, Outliner } from "./outlines";
import { type Plan, pinnedBefore, planFrom, toFollowAgain, withoutNotes } from "./plan";
import type { News } from "./run";
import { ServerEngine } from "./server";
import { Stretch } from "./stretch";

export interface FollowState {
  /** Whatever is drawn is followed. */
  isOn: boolean;
  /** How many objects are followed now, and how much of that is done, from 0 to 1. */
  objects: number;
  share: number;
  /** The model in the browser stopped. What it was following waits for it. */
  isBroken: boolean;
  /** The work is submitted as soon as nothing is followed any more. */
  isSubmitting: boolean;
}

interface Job {
  id: number;
  by: "browser" | "server";
  stretch: Stretch;
  /** Its outlines are made again: null until the model has seen what the person drew. */
  kind: AreaKind | null;
  isSeen?: boolean;
}

/** A track that objects are followed in, as it is now. */
interface Known {
  data: Track;
  jobs: Job[];
}

const KEPT = "oa-follow";
const QUIET = 150; // ms without another change before a corrected object is followed again
const SLOW = 150; // ms for a frame, from which on people hear once that it takes long
const SURE = 8; // times in a row that it has to be
const TOLD = "oa-follow-slow";

const problem = (message: string): LabelProblem[] => [{ annotation_id: null, field: "", message }];
const CHANGED = problem("Not submitted, because you changed something while objects were followed");
const BROKEN = problem(
  "Not submitted, because objects are not followed to the end. Try again, or stop following them",
);

const ordersOf = (jobs: readonly Job[]) =>
  jobs.flatMap(({ id, stretch }) => (stretch.isFollowed ? [] : [stretch.order(id)]));

let count = 0;

export class Follower {
  readonly store = createStore<FollowState>()(() => ({
    isOn: localStorage.getItem(KEPT) !== "no",
    ...{ objects: 0, share: 0, isBroken: false, isSubmitting: false },
  }));
  private readonly known = new Map<string, Known>();
  /** What was not finished in a track. A step back or forward to it goes on with that. */
  private readonly unfinished = new WeakMap<Track, Job[]>();
  private readonly server: ServerEngine | null;
  private outliner: Outliner | null = null;
  private isRemaking = false;
  private isOpen = false;
  private isRenewed = false;
  private slowFor = 0;
  /** What starts once nobody has changed anything for a moment. */
  private later: string[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** What somebody asked for with a key or a button, while that step is made. */
  private asked: ReadonlyMap<string, Plan> | null = null;
  /** Submitting waits for this. */
  private submit: ((problems?: LabelProblem[]) => void) | null = null;
  private readonly detach: () => void;

  constructor(
    private readonly session: EditorSession,
    private readonly player: Player,
    /** The model in the browser, when it is installed. */
    readonly engine: Engine | null,
    /** The model that makes outlines in the browser, when that is quick enough there. */
    private readonly segmenter: BrowserSegmenter | null,
    /** A connected model, which is better with outlines and masks. */
    modelId: string | null,
    /** Tells people that this device is slow. */
    private readonly tellSlow: (pace: number) => void,
  ) {
    const { item, task } = session.state.workspace;
    const size = { width: item.width ?? 0, height: item.height ?? 0 };
    this.server = modelId
      ? new ServerEngine(
          { ...size, taskId: task.id, modelId },
          (found) =>
            this.put([found], ({ stretch }) => {
              stretch.addKeyframes(found.keyframes, found.at, found.done);
            }),
          (error) => {
            toastError(error);
            this.drop((job) => job.by === "server");
            this.submit?.(BROKEN);
          },
        )
      : null;
    const { onStep: heard, beforeSubmit: before } = session;
    session.onStep = this.changed;
    session.beforeSubmit = async () => {
      const problems = await before?.();
      return problems?.length ? problems : this.end();
    };
    const stop = session.store.subscribe(({ labels }, was) => {
      if (labels === was.labels) return;
      const isReplayed = session.replaying;
      queueMicrotask(() => this.check(isReplayed));
    });
    this.detach = () => {
      stop();
      session.onStep = heard;
      session.beforeSubmit = before;
    };
  }

  destroy(): void {
    this.detach();
    clearTimeout(this.timer);
    this.drop(() => true);
    if (this.isOpen) this.engine?.close();
    this.outliner?.close();
    this.submit?.(CHANGED);
  }

  /** Gets the model and the video ready, so that the first object does not wait for them. */
  prepare(): void {
    if (this.engine && !this.isOpen) this.open(this.player.url);
  }

  turn(isOn: boolean): void {
    localStorage.setItem(KEPT, isOn ? "yes" : "no");
    this.store.setState({ isOn });
  }

  // --- What is followed ----------------------------------------------------------------------

  /** An outline moves with its box. A brushed area has to be made again, so that needs a model. */
  private byWhat({ kind }: Label): Job["by"] | null {
    const isBetter = kind === "polygon" || kind === "mask" || (kind === "bbox" && !this.engine);
    if (this.server && isBetter) return "server";
    return this.engine && (kind !== "mask" || this.segmenter) ? "browser" : null;
  }

  /** What is selected, or else what is in view here and only ends or stands still further on. */
  private plansFor({ tracks, frame, player }: Here, way: 1 | -1): Map<string, Plan> {
    const isLast = ({ data }: TrackLabel) =>
      !data.keyframes.some((k) => (k.frame - frame) * way > 0);
    const all = [...this.session.state.labels.values()].flatMap((l) => asTrack(l) ?? []);
    const wanted = tracks.length ? tracks : all.filter(isLast);
    return new Map(
      wanted.flatMap((label) => {
        if (!this.byWhat(label) || !shapeAt(label.data, frame)) return [];
        const plan = planFrom(label.data, frame, way, player.count, true);
        return plan ? [[label.id, plan] as const] : [];
      }),
    );
  }

  can(at: Here, way: 1 | -1): boolean {
    return this.plansFor(at, way).size > 0;
  }

  /** Follows what is selected from this frame on, or back from it. That is a step of its own. */
  run(at: Here, way: 1 | -1): void {
    const plans = this.plansFor(at, way);
    if (!plans.size) return;
    this.asked = plans;
    this.session.change((draft) => {
      for (const id of plans.keys()) {
        const label = draft.get(id)!;
        draft.put({ ...label, data: { ...label.data } } as Label, true);
      }
    });
    this.asked = null;
  }

  /** Somebody changed labels: what has to be followed because of it, or again. */
  readonly changed = (step: Step): void => {
    this.submit?.(CHANGED);
    const isDrawing = [...step.values()].every(({ before }) => !before);
    const going: { id: string; job: Job }[] = [];
    const tracks: { label: TrackLabel; data: Track; plans: Plan[] }[] = [];
    for (const [id, { before, after }] of step) {
      const [was, label] = [asTrack(before ?? undefined)?.data, asTrack(after ?? undefined)];
      if (was && was === label?.data) continue; // another class, for example
      const running = this.known.get(id)?.jobs ?? [];
      going.push(...running.map((job) => ({ id, job })));
      this.drop((_, of) => of === id);
      if (!label || !this.byWhat(label)) continue;
      let data = was && running.length ? withoutNotes(was, label.data) : label.data;
      const isOwn = was ? true : isDrawing && label.source === "human";
      const isWanted = isOwn && (this.store.getState().isOn || running.length > 0);
      const frames = isWanted && !this.asked ? toFollowAgain(was, data) : [];
      const asked = this.asked?.get(id);
      if (was) for (const from of frames) data = pinnedBefore(was, data, from);
      const plans = frames.flatMap((from) => planFrom(data, from, 1, this.player.count) ?? []);
      tracks.push({ label, data, plans: asked ? [asked] : plans });
    }
    for (const { id, job } of going) {
      const { front, plan } = job.stretch;
      const { way } = plan;
      // After a split, the object goes on in the other part.
      const home =
        tracks.find(({ data }) => shapeAt(data, front)) ?? tracks.find((t) => t.label.id === id);
      const isCovered = home?.plans.some(
        (p) => p.way === way && (front - p.from) * way >= 0 && (p.to - front) * way >= 0,
      );
      const again = home && !isCovered && planFrom(home.data, front, way, this.player.count);
      if (again) home.plans.push(again);
    }
    const noted: Label[] = [];
    for (const { label, data, plans } of tracks) {
      if (!plans.length) continue;
      const by = this.byWhat(label)!;
      const jobs = plans.map((plan) => {
        count += 1;
        const stretch = new Stretch(plan, data, label.kind as Form["kind"]);
        const isArea = label.kind === "polygon" || label.kind === "mask";
        const kind = isArea && by === "browser" && this.segmenter ? (label.kind as AreaKind) : null;
        if (kind) stretch.remakes(true);
        return { id: count, by, stretch, kind };
      });
      this.known.set(label.id, { data, jobs });
      this.unfinished.set(data, jobs);
      if (data !== label.data) noted.push({ ...label, data } as Label);
      this.later.push(label.id);
      // The frames around it are followed again, which is better than moving them along.
      const { offer } = correctionsOf(this.session);
      if (offer.getState().last?.id === label.id) offer.setState({ last: null });
    }
    if (noted.length) this.session.goOn(noted);
    clearTimeout(this.timer);
    if (isDrawing || this.asked) this.start();
    else this.timer = setTimeout(() => this.start(), QUIET);
    this.tell();
  };

  /** Lets go of tracks that were changed by something else, and goes on with those that are back. */
  private check(isReplayed: boolean): void {
    const { labels } = this.session.state;
    const isGone = (id: string) => labels.get(id)?.data !== this.known.get(id)!.data;
    const gone = new Set([...this.known.keys()].filter(isGone));
    if (gone.size) this.drop((_, id) => gone.has(id));
    if (!isReplayed) return;
    this.submit?.(CHANGED);
    for (const [id, { data }] of labels) {
      const jobs = this.unfinished.get(data as Track);
      if (!jobs || this.known.has(id)) continue;
      this.known.set(id, { data: data as Track, jobs });
      this.later.push(id);
    }
    this.start();
  }

  private start(): void {
    const ids = this.later.splice(0);
    const jobs = ids.flatMap((id) => this.known.get(id)?.jobs.map((job) => ({ id, job })) ?? []);
    const here = jobs.filter(({ job }) => job.by === "browser");
    if (here.length) {
      if (this.isOpen) this.engine!.follow(ordersOf(here.map(({ job }) => job)));
      else this.open(this.player.url);
      void this.remake();
    }
    for (const { id, job } of jobs) {
      const label = this.session.state.labels.get(id) as TrackLabel | undefined;
      const shape = label && shapeAt(label.data, job.stretch.front);
      if (job.by !== "server" || !shape) continue;
      const { plan, front: from } = job.stretch;
      const kind = label.kind as Form["kind"];
      this.server!.follow({ job: job.id, plan, kind, classId: label.class_id, shape, from });
    }
    this.tell();
  }

  /** Opens the video, and follows in it whatever waits for that. */
  private open(url: string): void {
    const { fps, count: frames, video } = this.player;
    const { item } = this.session.state.workspace;
    const [width, height] = [item.width || video.videoWidth, item.height || video.videoHeight];
    const source = { url, fps, count: frames, width, height };
    this.isOpen = true;
    this.store.setState({ isBroken: false });
    this.engine!.open(source, { found: this.found, failed: this.failed });
    this.outliner?.close();
    this.outliner = this.segmenter && new Outliner(this.segmenter, source);
    const jobs = [...this.known].flatMap(([id, known]) =>
      known.jobs.filter((job) => job.by === "browser" && !this.later.includes(id)),
    );
    if (jobs.length) this.engine!.follow(ordersOf(jobs));
  }

  private readonly failed = async (isAddress: boolean): Promise<void> => {
    if (isAddress && !this.isRenewed) {
      // Links to files stop working after an hour or two.
      this.isRenewed = true;
      const url = await this.player.renew().catch(() => null);
      if (!this.isOpen) return;
      if (url) return this.open(url);
    }
    this.isOpen = false;
    this.store.setState({ isBroken: true });
    this.submit?.(BROKEN);
  };

  readonly retry = (): void => this.open(this.player.url);

  // --- What is found ---------------------------------------------------------------------------

  private readonly found = (news: News[], pace: number): void => {
    this.isRenewed = false;
    this.put(news, ({ stretch }, { rows, at, done }) => stretch.add(rows, at, done));
    void this.remake();
    // It is slower at first, and when the computer has something else to do for a moment.
    this.slowFor = pace < SLOW ? 0 : this.slowFor + 1;
    if (this.slowFor < SURE || localStorage.getItem(TOLD)) return;
    localStorage.setItem(TOLD, "yes");
    this.tellSlow(pace);
  };

  /** Makes outlines again in the boxes that were followed, one after the other. */
  private async remake(): Promise<void> {
    if (this.isRemaking) return;
    this.isRemaking = true;
    for (let job = this.toRemake(); job; job = this.toRemake()) {
      const { id, stretch, kind } = job;
      const { frame, box } = stretch.nextBox()!;
      const { original } = stretch;
      const outliner = this.outliner!;
      try {
        job.isSeen ??= await outliner.agrees(original.frame, kind!, original.shape);
        const shape = job.isSeen && (await outliner.at(frame, kind!, box));
        // It was stopped meanwhile, or goes on from somewhere else.
        if (stretch.nextBox()?.frame !== frame) continue;
        if (job.isSeen) this.put([{ job: id }], () => stretch.addOutline(shape || null));
        else this.withoutOutlines(job);
      } catch {
        // After the video was opened again, the new one goes on.
        if (outliner === this.outliner) this.withoutOutlines(job);
      }
    }
    this.isRemaking = false;
  }

  /** The one of which least is done. */
  private toRemake(): Job | undefined {
    const waiting = [...this.known.values()].flatMap(({ jobs }) =>
      jobs.filter((job) => job.kind && job.stretch.nextBox()),
    );
    const left = ({ stretch: { plan, reached } }: Job) => Math.abs(reached - plan.from);
    return waiting.toSorted((a, b) => left(a) - left(b))[0];
  }

  /** The model sees something else there, so an outline moves with its box, and an area stays. */
  private withoutOutlines(job: Job): void {
    const isArea = job.kind === "mask";
    job.kind = null;
    job.stretch.remakes(false);
    if (isArea) this.drop((one) => one === job);
    this.put([{ job: job.id }], () => {});
  }

  /** Puts what was found into the tracks. */
  private put<T extends Pick<News, "job">>(
    news: readonly T[],
    add: (job: Job, found: T) => void,
  ): void {
    const { labels } = this.session.state;
    const changed = new Map<string, Label>();
    for (const found of news) {
      const entry = [...this.known].find(([, { jobs }]) => jobs.some((j) => j.id === found.job));
      if (!entry) continue;
      const [id, known] = entry;
      const label = changed.get(id) ?? labels.get(id);
      if (label?.data !== known.data) continue;
      const job = known.jobs.find((j) => j.id === found.job)!;
      add(job, found);
      known.data = job.stretch.into(known.data);
      if (job.stretch.isOver) known.jobs = known.jobs.filter((j) => j !== job);
      if (known.jobs.length) this.unfinished.set(known.data, known.jobs);
      else this.known.delete(id);
      if (known.data !== label.data) changed.set(id, { ...label, data: known.data } as Label);
    }
    if (changed.size) this.session.goOn(changed.values());
    this.tell();
  }

  private tell(): void {
    const running = [...this.known.values()];
    const stretches = running.flatMap(({ jobs }) => jobs.map((job) => job.stretch));
    const far = (to: (stretch: Stretch) => number) =>
      stretches.reduce((sum, s) => sum + Math.abs(to(s) - s.plan.from), 0);
    const share = stretches.length ? far((s) => s.reached) / far((s) => s.plan.to) : 0;
    const now = this.store.getState();
    if (running.length !== now.objects || share !== now.share)
      this.store.setState({ objects: running.length, share });
    if (!running.length) this.submit?.();
  }

  // --- Stopping --------------------------------------------------------------------------------

  /** Stops, and keeps what was found up to now. */
  readonly stop = (): void => {
    for (const { data } of this.known.values()) this.unfinished.delete(data);
    this.drop(() => true);
    this.store.setState({ isBroken: false });
    this.tell();
  };

  private drop(isGone: (job: Job, id: string) => boolean): void {
    for (const [id, known] of this.known) {
      const gone = known.jobs.filter((job) => isGone(job, id));
      const ids = gone.map((job) => job.id);
      if (gone.some((job) => job.by === "browser")) this.engine?.stop(ids);
      if (gone.some((job) => job.by === "server")) this.server?.stop(ids);
      const jobs = known.jobs.filter((job) => !gone.includes(job));
      if (jobs.length) this.known.set(id, { ...known, jobs });
      else this.known.delete(id);
    }
  }

  /** Waits until everything is followed, before the work is submitted. */
  private end(): Promise<LabelProblem[] | undefined> | undefined {
    if (!this.known.size) return;
    if (this.store.getState().isBroken) return Promise.resolve(BROKEN);
    this.store.setState({ isSubmitting: true });
    return new Promise((done) => {
      this.submit = (problems) => {
        this.submit = null;
        this.store.setState({ isSubmitting: false });
        done(problems);
      };
    });
  }
}
