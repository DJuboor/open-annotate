/** A few workers that filter pieces of a recording, what was asked for last first. */
import type { Done, Task } from "./filters";

const WORKERS = 3;
const AT_ONCE = 6; // pieces that are loaded or filtered at the same time ...
const BEHIND = 2; // ... and how many of them for nobody who waits

interface Job {
  /** Loads what the piece is made of. */
  prepare: () => Promise<Omit<Task, "id">>;
  isUrgent: boolean;
  done: (found: Done) => void;
  fail: (error: Error) => void;
}

export class Workshop {
  private readonly workers: { worker: Worker; held: number }[] = [];
  private readonly urgent: Job[] = [];
  private readonly others: Job[] = [];
  private readonly given = new Map<number, Job>();
  private busy = 0;
  private behind = 0;
  private next = 0;
  private isClosed = false;

  /** Filters a piece when its turn has come. What somebody waits for comes before all others. */
  run(prepare: Job["prepare"], isUrgent: boolean): Promise<Done> {
    return new Promise((done, fail) => {
      const job = { prepare, isUrgent, done, fail };
      if (isUrgent) this.urgent.unshift(job);
      else this.others.push(job);
      this.go();
    });
  }

  close(): void {
    this.isClosed = true;
    for (const { worker } of this.workers) worker.terminate();
    this.urgent.length = this.others.length = 0;
  }

  private go(): void {
    while (this.busy < AT_ONCE && !this.isClosed) {
      const job = this.urgent.shift() ?? (this.behind < BEHIND ? this.others.shift() : undefined);
      if (!job) return;
      this.busy++;
      if (!job.isUrgent) this.behind++;
      const over = () => {
        this.busy--;
        if (!job.isUrgent) this.behind--;
        this.go();
      };
      this.finish(job).then(job.done, job.fail).finally(over);
    }
  }

  private async finish(job: Job): Promise<Done> {
    const task = { ...(await job.prepare()), id: ++this.next };
    return new Promise((done, fail) => {
      if (this.isClosed) return;
      this.given.set(task.id, { ...job, done, fail });
      const one = this.least();
      one.held++;
      one.worker.postMessage(
        task,
        task.sources.map((s) => s.values.buffer as ArrayBuffer),
      );
    });
  }

  /** The worker with the least to do. The first ones are started when there is something to do. */
  private least() {
    const [free] = [...this.workers].sort((a, b) => a.held - b.held);
    if (free && (!free.held || this.workers.length === WORKERS)) return free;
    const worker = new Worker(new URL("./filters.worker.ts", import.meta.url), { type: "module" });
    const one = { worker, held: 0 };
    worker.onmessage = ({ data }: MessageEvent<Done>) => {
      one.held--;
      this.given.get(data.id)?.done(data);
      this.given.delete(data.id);
    };
    worker.onerror = (event) => {
      for (const job of this.given.values()) job.fail(new Error(event.message));
      this.given.clear();
    };
    this.workers.push(one);
    return one;
  }
}
