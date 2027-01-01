/**
 * Follows many objects through one video, in as few steps as possible. Objects that are at the same
 * frame are looked for together, because five of them cost about twice as much as one. One that
 * starts behind the others catches up with them first.
 */
import type { Frames } from "./frames";
import { BACK, type Box, glance, isCut, type Picture, type Tracker } from "./tracker";

/** An object in one direction. */
export interface Order {
  job: number;
  /** Where somebody drew it, which says what it looks like. */
  drawn: { frame: number; box: Box };
  /** Where it is followed from: there, or from where it was followed to already. */
  from: { frame: number; box: Box; isHidden: boolean };
  /** The last frame that it is wanted in. Before the first one, it is followed backwards. */
  to: number;
}

export interface Row {
  frame: number;
  /** null while it is out of view. */
  box: Box | null;
}

/** What happened to an object since the last time. */
export interface News {
  job: number;
  rows: Row[];
  /** The last frame that was looked at. */
  at: number;
  /** end: it was followed as far as it was wanted. gone: it does not come back, or the scene ends. */
  done: "end" | "gone" | null;
}

interface Job extends Order {
  way: 1 | -1;
  /** The last frame in which it was seen, and whether it was at the edge of the picture there. */
  seen: number;
  isAtEdge: boolean;
  /** Frames without it, until it is clear whether it was back in them already. */
  missing: Row[];
}

/** Objects that are at the same frame. */
interface Group {
  way: 1 | -1;
  at: number;
  /** Followed already, and those that wait for their first frame. */
  jobs: Job[];
  waiting: Job[];
  frames: ReturnType<Frames> | null;
  upcoming: ReturnType<ReturnType<Frames>["next"]> | null;
  before: Float32Array | null;
  /** How many frames it was followed through since it started. */
  steps: number;
  /** When it was its turn last. */
  turn: number;
}

const TURN = 200; // ms until another group gets its turn, and the page hears what was found
const NEAR = 300; // frames behind others in which an object catches up with them
const FIRST = 20; // frames that are followed at once, so that people see that it works
const OPEN = 3; // groups that work at the same time, each of which decodes the video
const GONE = 30; // seconds without it after which it does not come back
const LEFT = 1; // the same for what was at the edge of the picture
const EDGE = 0.01; // how near to the edge that is, as a share of the picture

export class Run {
  private groups: Group[] = [];
  private news = new Map<number, News>();
  private isWorking = false;

  /**
   * @param every How many frames it goes on at once. In between, objects move evenly.
   * @param tell Hears what was found, and how many milliseconds each frame took.
   * @param failed What went wrong. Everything that was being followed is forgotten then.
   */
  constructor(
    private readonly tracker: Tracker,
    private readonly frames: Frames,
    private readonly video: { fps: number; count: number; width: number; height: number },
    private readonly every: number,
    private readonly tell: (news: News[], pace: number) => void,
    private readonly failed: (error: unknown) => void,
  ) {}

  add(orders: readonly Order[]): void {
    for (const order of orders) {
      const { frame } = order.from;
      const way = order.to < frame ? -1 : 1;
      const job = { ...order, way, seen: frame, isAtEdge: false, missing: [] } as Job;
      const same = this.groups.find((g) => g.way === way && g.at === frame && !g.frames);
      if (same) same.waiting.push(job);
      else
        this.groups.push({
          ...{ way, at: frame, jobs: [], waiting: [job], frames: null, upcoming: null },
          ...{ before: null, steps: 0, turn: 0 },
        });
    }
    void this.work();
  }

  stop(ids: readonly number[]): void {
    for (const group of this.groups) {
      group.jobs = group.jobs.filter((j) => !ids.includes(j.job));
      group.waiting = group.waiting.filter((j) => !ids.includes(j.job));
    }
    for (const id of ids) {
      this.tracker.stop(id);
      this.news.delete(id);
    }
  }

  private async work(): Promise<void> {
    if (this.isWorking) return;
    this.isWorking = true;
    try {
      for (let group = this.next(); group; group = this.next()) await this.turn(group);
    } catch (error) {
      for (const group of this.groups) this.close(group);
      this.groups = [];
      this.news.clear();
      this.failed(error);
    } finally {
      this.isWorking = false;
    }
  }

  /** The group whose turn it is. Those ahead of another one wait until that is there too. */
  private next(): Group | undefined {
    const isNearBehind = (behind: Group, { at, way }: Group) => {
      const frames = (at - behind.at) * way;
      return behind.way === way && frames > 0 && frames <= NEAR;
    };
    return this.groups
      .filter((g) => g.steps < FIRST || !this.groups.some((other) => isNearBehind(other, g)))
      .slice(0, OPEN)
      .sort((a, b) => a.turn - b.turn)[0];
  }

  private async turn(group: Group): Promise<void> {
    const start = performance.now();
    const from = group.at;
    group.frames ??= this.frames(from, group.way > 0 ? this.video.count - 1 : 0, this.every);
    const isOver = () => performance.now() - start >= TURN || group.steps === FIRST;
    do {
      const { value, done } = await (group.upcoming ?? group.frames.next());
      group.upcoming = null;
      if (done) {
        // The file has fewer frames than it says.
        for (const job of [...group.jobs, ...group.waiting]) this.finish(job, "end");
        group.jobs = group.waiting = [];
        break;
      }
      // The next frame is decoded meanwhile.
      group.upcoming = group.frames.next();
      await this.look(group, value.frame, value.picture);
    } while (group.jobs.length + group.waiting.length && !isOver());
    group.turn = performance.now();
    const pace = (group.turn - start) / Math.max(1, Math.abs(group.at - from));
    if (!group.jobs.length && !group.waiting.length) {
      this.groups = this.groups.filter((g) => g !== group);
      this.close(group);
    }
    if (this.news.size) this.tell([...this.news.values()], pace);
    this.news.clear();
  }

  private close({ frames, upcoming }: Group): void {
    upcoming?.catch(() => {}); // nobody waits for it any more
    void frames?.return(undefined).catch(() => {});
  }

  private async look(group: Group, frame: number, picture: Picture): Promise<void> {
    const { way } = group;
    const now = glance(picture);
    if (group.before && isCut(group.before, now)) {
      for (const job of group.jobs) this.finish(job, "gone");
      group.jobs = [];
    }
    group.before = now;
    const isPast = ({ to }: Job) => (frame - to) * way > 0;
    const [right, down] = [picture.width / this.video.width, picture.height / this.video.height];
    const asked = group.jobs.filter((job) => !isPast(job));
    for (const job of group.jobs.filter(isPast)) this.finish(job, "end");
    group.jobs = asked;
    const seen = await this.tracker.step(
      picture,
      asked.map((j) => j.job),
    );
    for (const job of group.jobs) {
      const { box, earlier = [] } = seen.get(job.job)!;
      const inVideo = ([x, y, w, h]: Box): Box => [x / right, y / down, w / right, h / down];
      this.note(job, frame, box && inVideo(box), earlier.map(inVideo));
    }
    group.jobs = group.jobs.filter((job) => {
      const edge = job.isAtEdge ? LEFT : GONE;
      const isGone = Math.abs(frame - job.seen) > edge * this.video.fps;
      const isDone = isGone || (frame - job.to) * way >= 0;
      if (isDone) this.finish(job, isGone ? "gone" : "end");
      return !isDone;
    });
    group.at = frame;
    group.steps += 1;
    for (const other of this.groups) {
      const isReached = other.way === way && (frame - other.at) * way >= 0;
      if (other !== group && isReached && (frame - other.at) * way < this.every) {
        group.jobs.push(...other.jobs);
        group.waiting.push(...other.waiting);
        other.jobs = other.waiting = [];
        this.close(other);
      }
    }
    this.groups = this.groups.filter((g) => g === group || g.jobs.length || g.waiting.length);
    while (group.waiting.length) {
      const job = group.waiting[0]!;
      const inPicture = ([x, y, w, h]: Box): Box => [x * right, y * down, w * right, h * down];
      const { drawn, from } = job;
      const look =
        drawn.frame === frame ? picture : await this.pictureOf(drawn.frame).catch(() => picture);
      const boxes = [inPicture(drawn.box), inPicture(from.box)] as const;
      await this.tracker.start(job.job, look, ...boxes, from.isHidden);
      // It may have been stopped meanwhile.
      if (group.waiting[0] === job) group.jobs.push(group.waiting.shift()!);
      else if (!group.waiting.includes(job)) this.tracker.stop(job.job);
    }
  }

  private async pictureOf(frame: number): Promise<Picture> {
    for await (const { picture } of this.frames(frame, frame, 1)) return picture;
    throw new Error("The video has no such frame");
  }

  /** Writes down where it is. When it was back a little earlier already, that is known only now. */
  private note(job: Job, frame: number, box: Box | null, earlier: Box[]): void {
    const { missing } = job;
    if (!box) {
      missing.push({ frame, box });
      if (missing.length >= BACK.frames) this.say(job, missing.splice(0, 1));
      return;
    }
    for (const [i, was] of earlier.toReversed().entries()) {
      const row = missing.at(-1 - i);
      if (row) row.box = was;
    }
    this.say(job, [...missing.splice(0), { frame, box }]);
    job.seen = frame;
    const { width, height } = this.video;
    const [x, y, w, h] = box;
    job.isAtEdge =
      Math.min(x, width - x - w) < EDGE * width || Math.min(y, height - y - h) < EDGE * height;
  }

  private say(job: Job, rows: Row[]): News {
    const last = rows.at(-1)?.frame;
    const news = this.news.get(job.job) ?? { job: job.job, rows: [], at: job.seen, done: null };
    news.rows.push(...rows);
    news.at = last ?? news.at;
    this.news.set(job.job, news);
    return news;
  }

  private finish(job: Job, done: "end" | "gone"): void {
    this.say(job, job.missing.splice(0)).done = done;
    this.tracker.stop(job.job);
  }
}
