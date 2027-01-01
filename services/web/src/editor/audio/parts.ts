/**
 * Labeling a recording in parts of the same length, such as the half minutes of a night's sleep.
 *
 * One part is marked, or several next to each other. A class is for what is marked, and the part
 * after it is next. Parts of the same class that touch are one label.
 */
import { count, plural } from "@/lib/format";
import { confirm } from "@/ui";
import type { EditorSession } from "../session";
import { newId } from "../types";
import { type Range, type Segment, type SegmentLabel, segmentsOf } from "./segments";

const TOUCHING = 1; // ms between labels that lie next to each other all the same
const LEAST = 0.05; // of a part: files are often a little longer than what was recorded
const OPENING = 30_000; // ms that are shown at first, or one part when that is longer

/** What the editors for sound and for measurements know that this needs. */
interface Recording {
  readonly session: EditorSession;
  readonly duration: number;
  /** Whether a class is for whole parts. Others mark what happens in between. */
  isInParts(classId: string): boolean;
  /** What is on screen. */
  readonly shown: Range;
  /** The marks moved: brings them into sight. */
  marked(range: Range): void;
}

export class Parts {
  /** What the next class is for: whole parts, of which the last one may end after the recording. */
  marked: Range;
  /** The part from which more are marked. */
  private from = 0;
  private known: { for: unknown; by: (Segment | undefined)[] } | null = null;

  constructor(
    readonly length: number,
    private readonly recording: Recording,
  ) {
    this.marked = { start: 0, end: length };
    const { session } = recording;
    session.onPickClass = (classId, isGiven) => {
      if (!isGiven) this.label(classId);
    };
    session.beforeSubmit = () => this.askAboutLeft();
  }

  destroy(): void {
    const { session } = this.recording;
    session.onPickClass = null;
    session.beforeSubmit = null;
  }

  isFor(classId: string): boolean {
    return this.recording.isInParts(classId);
  }

  get count(): number {
    return Math.max(1, Math.ceil(this.recording.duration / this.length - LEAST));
  }
  /** The number of the part at a time. */
  at(ms: number): number {
    return Math.max(0, Math.min(this.count - 1, Math.floor(ms / this.length + 1e-6)));
  }
  private get first(): number {
    return this.at(this.marked.start);
  }
  private get last(): number {
    return this.at(this.marked.end - this.length / 2);
  }

  /** The closest view of whole parts to one that somebody moved or zoomed to. */
  whole(from: number, scale: number, width: number): { from: number; scale: number } {
    const { length, count } = this;
    const some = Math.max(1, Math.min(count, Math.round(width / scale / length)));
    const first = Math.max(0, Math.min(count - some, Math.round(from / length)));
    return { from: first * length, scale: width / (some * length) };
  }
  /** How much is shown at first. */
  get opening(): number {
    return Math.min(this.count, Math.max(1, Math.round(OPENING / this.length))) * this.length;
  }

  // --- What has which label --------------------------------------------------------------------

  private get stretches(): Segment[] {
    return segmentsOf(this.recording.session.state.labels).filter(
      (s) => s.end > s.start && this.isFor(s.label.class_id),
    );
  }

  /** The label of each part: the one that covers its middle. */
  private get labels(): (Segment | undefined)[] {
    const { labels } = this.recording.session.state;
    const { count, length } = this;
    if (this.known?.for !== labels || this.known.by.length !== count) {
      const by = new Array<Segment | undefined>(count).fill(undefined);
      // The last part ends with the recording, so its middle comes earlier.
      const middle = (i: number) =>
        (i * length + Math.min((i + 1) * length, this.recording.duration)) / 2;
      for (const segment of this.stretches)
        for (let i = this.at(segment.start); i < count && middle(i) < segment.end; i++)
          if (middle(i) >= segment.start) by[i] = segment;
      this.known = { for: labels, by };
    }
    return this.known.by;
  }

  private classOf(part: number): string | undefined {
    return this.labels[part]?.label.class_id;
  }

  /** The parts without a label. */
  get unlabeled(): Range[] {
    const { length } = this;
    const { duration } = this.recording;
    return this.labels.flatMap((label, i) =>
      label ? [] : [{ start: i * length, end: Math.min(duration, (i + 1) * length) }],
    );
  }

  // --- Finding the way -------------------------------------------------------------------------

  /** Marks the parts from one to another. */
  mark(from: number, to = from): void {
    this.from = from;
    this.set(Math.min(from, to), Math.max(from, to));
  }
  /** Marks everything from the part that was marked first to this one. */
  extend(to: number): void {
    this.set(Math.min(this.from, to), Math.max(this.from, to));
  }
  /** The whole parts from one time to another. */
  over(a: number, b: number): Range {
    const [first, last] = [this.at(Math.min(a, b)), this.at(Math.max(a, b))];
    return { start: first * this.length, end: (last + 1) * this.length };
  }
  /** Marks the parts that a label covers. */
  markOver({ start, end }: Range): void {
    this.mark(this.at(start + this.length / 2), this.at(end - this.length / 2));
  }
  private set(first: number, last: number): void {
    this.marked = { start: first * this.length, end: (last + 1) * this.length };
    this.recording.marked(this.marked);
  }

  /** To the part after or before. It begins where people look. */
  step(by: 1 | -1): void {
    const { shown } = this.recording;
    const { count } = this;
    const [low, high] = [this.at(shown.start), this.at(shown.end - this.length / 2)];
    const isSeen = this.first <= high && this.last >= low;
    const from = by > 0 ? this.last : this.first;
    const to = isSeen ? from + by : by > 0 ? low : high;
    this.mark(Math.max(0, Math.min(count - 1, to)));
  }

  /** To the next place where the label changes, or back to where this one or the last began. */
  jump(by: 1 | -1): void {
    let to = by > 0 ? this.last + 1 : this.first - 1;
    while (to > 0 && to < this.count - 1 && this.classOf(to) === this.classOf(to - 1)) to += by;
    this.mark(Math.max(0, Math.min(this.count - 1, to)));
  }

  /** To the next part without a label. */
  next(): void {
    const { labels, last } = this;
    const after = labels.findIndex((label, i) => !label && i > last);
    const to = after < 0 ? labels.indexOf(undefined) : after;
    if (to >= 0) this.mark(to);
  }

  /** Every part should get a label here, and one that was passed over is easy to miss. */
  private async askAboutLeft() {
    const { session, duration } = this.recording;
    const left = duration && !session.state.readOnly ? this.unlabeled.length : 0;
    if (!left) return;
    const sure = await confirm({
      title: `${count(left)} of ${plural(this.count, "part")} ${left === 1 ? "has" : "have"} no label`,
      body: "Cancel to go to the next one.",
      action: "Submit anyway",
    });
    if (sure) return;
    session.select([]);
    // The part where somebody stopped is the first one that they missed.
    if (this.labels[this.first]) this.next();
    else this.mark(this.first);
    return [
      { annotation_id: null, field: "", message: "Not submitted. This part has no label yet" },
    ];
  }

  // --- Labeling --------------------------------------------------------------------------------

  /**
   * Gives what is marked a class, and marks the next part.
   *
   * @param upToChange Also what follows with the same label as the last one that is marked. What has
   *   none gets one only as far as it is shown, so that nobody labels what they never saw.
   */
  label(classId: string, upToChange = false): void {
    const { session, shown } = this.recording;
    if (session.state.readOnly || !this.isFor(classId)) return;
    const { count, first } = this;
    let { last } = this;
    if (upToChange) {
      const before = this.classOf(last);
      const next = this.labels.findIndex((s, i) => i > last && s?.label.class_id !== before);
      const end = next < 0 ? count - 1 : next - 1;
      last = before ? end : Math.max(last, Math.min(end, this.at(shown.end - this.length / 2)));
    }
    this.put(first, last, classId);
    session.store.setState({ activeClass: classId });
    session.select([]);
    this.mark(Math.min(count - 1, last + 1));
  }

  /** Takes the labels away from what is marked. */
  clear(): void {
    if (!this.recording.session.state.readOnly) this.put(this.first, this.last, null);
  }

  private put(first: number, last: number, classId: string | null): void {
    const { session, duration } = this.recording;
    const { length } = this;
    let [start, end] = [first * length, Math.min(duration, (last + 1) * length)];
    session.change((draft) => {
      const joined: Segment[] = [];
      for (const segment of this.stretches) {
        const { label } = segment;
        if (segment.start > end + TOUCHING || segment.end < start - TOUCHING) continue;
        if (label.class_id === classId) {
          joined.push(segment);
          continue;
        }
        const before = start - segment.start > TOUCHING;
        const after = segment.end - end > TOUCHING;
        const cut = (part: Partial<SegmentLabel["data"]>) => ({ ...label.data, ...part });
        if (segment.start >= end - TOUCHING || segment.end <= start + TOUCHING) continue;
        if (before) draft.put({ ...label, data: cut({ end_ms: start }) });
        const rest = { ...label, data: cut({ start_ms: end }) };
        if (after && before)
          draft.put({ ...rest, id: newId(), edited: label.source !== "human" || label.edited });
        else if (after) draft.put(rest);
        else if (!before) draft.remove(segment.id);
      }
      if (!classId) return;
      const [one, ...others] = joined;
      // Whoever says the same as a suggestion has checked it when all of it was marked.
      const isChecked = !!one && one.start >= start - TOUCHING && one.end <= end + TOUCHING;
      for (const other of joined) {
        start = Math.min(start, other.start);
        end = Math.max(end, other.end);
      }
      for (const { id } of others) draft.remove(id);
      const data = { start_ms: start, end_ms: end };
      if (one) {
        const edited = one.label.edited || (isChecked && one.label.source !== "human");
        const isSame = start === one.start && end === one.end && edited === one.label.edited;
        if (!isSame) draft.put({ ...one.label, data: { ...one.label.data, ...data }, edited });
      } else
        draft.put({
          ...{ id: newId(), class_id: classId, kind: "segment", data, attributes: {} },
          ...{ source: "human", confidence: null, edited: false },
        } as SegmentLabel);
    });
  }
}
