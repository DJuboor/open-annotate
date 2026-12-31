/**
 * Sends files straight to storage, several at a time, and adds them to their dataset. It belongs
 * to the tab and not to a page, so people can go on working elsewhere in the app.
 */
import { create } from "zustand";
import { ApiError, http, refresh, type Schemas } from "@/api/client";
import { isServerThere } from "@/api/storage";
import { count, plural } from "@/lib/format";
import type { FoundFile, Modality } from "@/ui";
import { endingsOf } from "./add/check";
import { refreshItems } from "./data";
import { parcelsOf } from "./scans";

/** A file to send, with what its name does not say: that a table holds measurements over time. */
export interface Outgoing extends FoundFile {
  /** How many files are in an archive. The server takes them out of it. */
  holds?: number;
  modality?: Modality;
  metadata?: Record<string, unknown>;
}

interface Entry extends Omit<Outgoing, "file"> {
  file: Blob;
  /** It says something about the items, and is none. */
  isTable?: boolean;
  /** Files of medical images that go together. The server says what became of them at the end. */
  files?: number;
  tries: number;
  sent: number;
  target?: { url: string; headers: Record<string, string>; uri: string };
  error?: string;
}

/** How an upload is doing, for screens. */
export interface Progress {
  id: number;
  datasetId: string;
  datasetName: string;
  files: number;
  bytes: number;
  sentBytes: number;
  added: number;
  updated: number;
  /** The id of the first new item. Those that were there before have lower ones. */
  firstId: string | null;
  failed: { path: string; error: string }[];
  state: "running" | "paused" | "waiting" | "finished";
  /** All files are there, and the server finds out which of them are one medical image. */
  isSorting: boolean;
  hasScans: boolean;
  /** The archive or table that the server is reading. */
  reading: string | null;
  /** What the server says about medical images, such as slices that are missing, and tables. */
  notes: string[];
  /** Why it stopped, when it was not somebody's wish. */
  problem: string | null;
  /** Milliseconds, once there is something to judge by. */
  left: number | null;
}

/** The server is there, but its bucket is not to be reached from this page. */
export const NO_WAY = "This browser cannot send files to the storage";

export const useUploads = create<{ uploads: Progress[] }>()(() => ({ uploads: [] }));
/** How much of an upload is sent, from 0 to 1. */
export const shareOf = (u: Progress): number => (u.bytes ? u.sentBytes / u.bytes : 0);

/** "30 of them were here already", or nothing when all are new. */
export function hereBefore(
  { copies, alike }: Pick<Schemas["DuplicatesCount"], "copies" | "alike">,
  added: number,
): string | null {
  if (!copies && !alike) return null;
  if (added === 1)
    return copies ? "It was here already." : "It looks almost like one that was here already.";
  const were = (n: number) => `${count(n)} of them ${n === 1 ? "was" : "were"} here already`;
  if (!copies)
    return `${count(alike!)} of them ${alike === 1 ? "looks" : "look"} almost like one that was here already.`;
  if (alike)
    return `${were(copies)}, and ${count(alike)} more look${alike === 1 ? "s" : ""} almost like one that was.`;
  return alike === null
    ? `${were(copies)}. This counts only files that are exactly the same.`
    : `${were(copies)}.`;
}

const engines = new Map<number, Upload>();
let last = 0;

/** Sends files and archives of them, and then tables that say something about them. */
export function startUpload(
  dataset: { id: string; name: string },
  files: Outgoing[],
  tags: string[],
  tables: FoundFile[] = [],
): void {
  const upload = new Upload(++last, dataset, files, tags, tables);
  engines.set(upload.id, upload);
  upload.run();
}
export const pauseUpload = (id: number) => engines.get(id)?.pause();
export const resumeUpload = (id: number) => engines.get(id)?.resume();
export const retryFailed = (id: number) => engines.get(id)?.retry();
/** Stops an upload. What was added stays. */
export function endUpload(id: number): void {
  const upload = engines.get(id);
  upload?.pause();
  void upload?.passOn();
  engines.delete(id);
  useUploads.setState(({ uploads }) => ({ uploads: uploads.filter((u) => u.id !== id) }));
}

/**
 * Adds what is still on its way to a project as well, for a project that was created before its
 * files were all there.
 */
export function alsoAddTo(datasetId: string, projectId: string): void {
  for (const upload of engines.values()) {
    if (upload.datasetId === datasetId && !upload.isFinished) upload.projectId = projectId;
  }
}

/** What to do about an answer of the storage: 0 is no answer at all. */
export function whatNext(
  status: number,
  tries: number,
): "done" | "wait" | "new link" | "later" | "give up" {
  if (status >= 200 && status < 300) return "done";
  if (status === 0) return "wait"; // the connection is gone, which says nothing about the file
  if ((status === 403 || status === 400) && tries < 2) return "new link"; // it expired
  if ((status >= 500 || status === 429 || status === 408) && tries < 5) return "later";
  return "give up";
}

/** Milliseconds until the rest is sent, from how much was sent when during the last seconds. */
export function timeLeft(samples: [at: number, sent: number][], total: number): number | null {
  const [first, end] = [samples[0], samples.at(-1)];
  if (!first || !end || end[0] - first[0] < 2000 || end[1] <= first[1]) return null;
  return ((total - end[1]) * (end[0] - first[0])) / (end[1] - first[1]);
}

interface Report {
  created?: number;
  updated?: number;
  notes?: string[];
  errors?: { key?: string | null; message?: string }[];
  /** Files that were left out, by their endings. */
  skipped?: Record<string, number>;
  /** Why it stopped. */
  problem: string | null;
}

const TOGETHER = 5;
const LINKS = 100;
const ADD = 200;
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

class Upload {
  private queue: Entry[];
  private sending = new Map<Entry, XMLHttpRequest>();
  private arrived: Entry[] = [];
  private failed: Entry[] = [];
  private isPaused = false;
  private isWaiting = false; // for the connection, which one file at a time tries again
  private holdUntil = 0;
  private problem: string | null = null;
  private isLinking = false;
  private isAdding = false;
  private doneBytes = 0;
  private counts: Pick<Progress, "added" | "updated" | "firstId"> = {
    added: 0,
    updated: 0,
    firstId: null,
  };
  private scans: string[] = []; // addresses of what is there, until an import takes them
  private isSorting = false;
  private hasScans = false;
  private packed: Entry[] = []; // archives that are there, and tables about the files
  private read: Entry[] = []; // tables, which can be about files that come later
  private reading: string | null = null;
  private notes: string[] = [];
  private samples: [number, number][] = [];
  private lastTold = 0;
  private total: { files: number; bytes: number };
  /** Gets everything that arrives, once it is all there. */
  projectId: string | null = null;

  constructor(
    readonly id: number,
    private dataset: { id: string; name: string },
    files: Outgoing[],
    private tags: string[],
    tables: FoundFile[],
  ) {
    const parcels = parcelsOf(files.filter((f) => f.isScan));
    this.hasScans = parcels.length > 0;
    this.queue = [
      ...files.filter((f) => !f.isScan).map((file) => ({ ...file, tries: 0, sent: 0 })),
      ...parcels.map(({ name, file, files }) => {
        const url = `/api/v1/datasets/${dataset.id}/scans?name=${encodeURIComponent(name)}`;
        return {
          path: name,
          file,
          files,
          tries: 0,
          sent: 0,
          target: { url, headers: {}, uri: "" },
        };
      }),
      ...tables.map(({ path, file }) => ({ path, file, isTable: true, tries: 0, sent: 0 })),
    ];
    // A parcel weighs more than what is in it.
    const bytes = this.queue.reduce((sum, e) => sum + e.file.size, 0);
    this.total = { files: files.reduce((sum, f) => sum + (f.holds ?? 1), 0), bytes };
  }

  get datasetId(): string {
    return this.dataset.id;
  }

  get isFinished(): boolean {
    return this.areAllHere && !this.packed.length && !this.reading;
  }

  /** Every file that becomes an item is one. */
  private get areAllHere(): boolean {
    const isSent = !this.queue.length && !this.sending.size && !this.arrived.length;
    return isSent && !this.isAdding && !this.isSorting && !this.scans.length;
  }

  /** Hands the items to the project. What it has already is left out, so doing it again is safe. */
  async passOn(): Promise<void> {
    const project_id = this.projectId;
    if (!project_id || !(this.counts.added + this.counts.updated)) return;
    this.projectId = null;
    try {
      await http.POST("/projects/{project_id}/batches", {
        params: { path: { project_id } },
        body: {
          name: `${this.dataset.name} 2`, // the project named its first batch after the dataset
          dataset_id: this.dataset.id,
          items: { filter: { not_in_project: project_id } },
        },
      });
      void refresh(
        "/projects/{project_id}/batches",
        "/projects/{project_id}",
        "/orgs/{org_id}/jobs",
      );
    } catch {
      this.projectId = project_id;
      this.problem =
        "The files are in the dataset, but could not be added to the project. Use Add data there.";
    }
  }

  run(): void {
    if (!this.isPaused) {
      void this.link();
      const together = this.isWaiting ? 1 : TOGETHER;
      while (Date.now() >= this.holdUntil && this.sending.size < together) {
        const next = this.queue.findIndex((e) => e.target);
        if (next < 0 || next >= LINKS * 2) break;
        this.send(this.queue.splice(next, 1)[0]!);
      }
      void this.add();
      void this.sort();
      void this.open();
    }
    this.tell();
  }

  pause(): void {
    this.isPaused = true;
    for (const [entry, request] of this.sending) {
      request.abort();
      entry.sent = 0;
      this.queue.unshift(entry);
    }
    this.sending.clear();
    this.samples = [];
    this.tell(true);
  }

  resume(): void {
    this.isPaused = false;
    this.isWaiting = false;
    this.holdUntil = 0;
    this.problem = null;
    this.run();
  }

  retry(): void {
    for (const { file } of this.failed) this.doneBytes -= file.size;
    this.queue.push(
      ...this.failed.map((e) => ({
        ...e,
        tries: 0,
        sent: 0,
        target: e.files ? e.target : undefined,
      })),
    );
    this.failed = [];
    this.packed.push(...this.read.splice(0)); // they are also about the files that come now
    this.resume();
  }

  /** Links expire, so they are asked for shortly before they are needed. */
  private async link(): Promise<void> {
    const ahead = this.queue.slice(0, LINKS);
    const without = ahead.filter((e) => !e.target);
    if (this.isLinking || !without.length || ahead.length - without.length > TOGETHER * 2) return;
    this.isLinking = true;
    await this.ask(async () => {
      const { data } = await http.POST("/datasets/{dataset_id}/uploads", {
        params: { path: { dataset_id: this.dataset.id } },
        body: { files: without.map((e) => ({ name: e.path, size: e.file.size })) },
      });
      without.forEach((entry, i) => {
        entry.target = data![i];
      });
    });
    this.isLinking = false;
    this.run();
  }

  /** Calls the API until it can be reached. Any other problem stops the upload. */
  private async ask(call: () => Promise<void>): Promise<boolean> {
    for (let i = 0; !this.isPaused; i++) {
      try {
        await call();
        this.isWaiting = false;
        return true;
      } catch (error) {
        const status = error instanceof ApiError ? error.status : 1;
        if (status !== 0 && status < 500) {
          this.pause();
          this.problem = error instanceof Error ? error.message : "Something went wrong";
          this.tell(true);
          return false;
        }
        this.isWaiting = true;
        this.tell(true);
        await wait(Math.min(1000 * 2 ** i, 10_000));
      }
    }
    return false;
  }

  private send(entry: Entry): void {
    const { target, file } = entry;
    const request = new XMLHttpRequest();
    this.sending.set(entry, request);
    request.open(entry.files ? "POST" : "PUT", target!.url);
    for (const [name, value] of Object.entries(target!.headers)) {
      request.setRequestHeader(name, value);
    }
    request.upload.onprogress = (e) => {
      entry.sent = e.loaded;
      if (this.isWaiting) {
        this.isWaiting = false;
        this.run();
      }
      this.tell();
    };
    request.onloadend = () => {
      // Pausing has already put it back.
      if (this.sending.get(entry) !== request) return;
      this.sending.delete(entry);
      // A bucket answers with XML, and says nothing there that helps.
      const isOurs = request.getResponseHeader("Content-Type")?.includes("json");
      const answer = isOurs ? JSON.parse(request.responseText || "{}") : {};
      if (answer.uri) entry.target!.uri = answer.uri;
      void this.ended(entry, request.status, answer);
    };
    request.send(file);
  }

  private async ended(
    entry: Entry,
    status: number,
    answer: { code?: string; message?: string },
  ): Promise<void> {
    // Without its storage the server can take none of the files, so none of them has failed.
    const isStuck = answer.code === "storage_unavailable";
    const wanted = whatNext(isStuck ? 0 : status, ++entry.tries);
    const next = entry.files && wanted === "new link" ? "give up" : wanted;
    if (next !== "wait") {
      this.isWaiting = false;
      this.problem = null;
    }
    if (next === "done") {
      entry.sent = 0;
      this.doneBytes += entry.file.size;
      if (entry.files) this.scans.push(entry.target!.uri);
      else if (entry.isTable || entry.holds !== undefined) this.packed.push(entry);
      else this.arrived.push(entry);
    } else if (next === "give up") {
      this.fail(
        entry,
        answer.message ?? `The storage refused it (${status}). The log of the server says more`,
      );
    } else {
      entry.sent = 0;
      if (next === "new link") entry.target = undefined;
      if (next === "wait") {
        entry.tries--;
        const isReadable = await entry.file
          .slice(0, 1)
          .arrayBuffer()
          .then(
            () => true,
            () => false,
          );
        if (!isReadable) {
          this.fail(entry, "This file cannot be read any more. Was it moved or changed?");
          return this.run();
        }
        this.problem = isStuck ? answer.message! : (await isServerThere()) ? NO_WAY : null;
        this.isWaiting = true;
      }
      this.queue.unshift(entry);
      if (next !== "new link") {
        const pause = next === "wait" ? 2000 : 500 * 2 ** entry.tries;
        this.holdUntil = Date.now() + pause;
        this.tell(true);
        await wait(pause + 10);
      }
    }
    this.run();
  }

  private fail(entry: Entry, error: string): void {
    this.doneBytes += entry.file.size;
    this.failed.push({ ...entry, sent: 0, error });
  }

  /** What has arrived becomes items, many in one request. */
  private async add(now = false): Promise<void> {
    if (this.isAdding || !this.arrived.length) return;
    const isLast = !this.queue.length && !this.sending.size;
    if (this.arrived.length < ADD && !isLast && !now) return this.addSoon();
    this.isAdding = true;
    const part = this.arrived.splice(0, ADD * 2);
    const isAdded = await this.ask(async () => {
      const { data } = await http.POST("/datasets/{dataset_id}/items", {
        params: { path: { dataset_id: this.dataset.id } },
        body: {
          items: part.map(({ path, target, modality, metadata }) => ({
            key: path,
            uri: target!.uri,
            tags: this.tags,
            modality,
            metadata,
          })),
        },
      });
      this.counts.added += data!.created;
      this.counts.updated += data!.updated;
      const { first_id } = data!;
      // Ids begin with the time, so they sort like it.
      if (first_id && !(this.counts.firstId && this.counts.firstId < first_id))
        this.counts.firstId = first_id;
      for (const { row, message } of data!.errors) {
        this.failed.push({ ...part[row]!, error: message });
      }
    });
    if (!isAdded) this.arrived.unshift(...part);
    this.isAdding = false;
    if (isAdded) void refreshItems();
    this.run();
  }

  /** Makes items from the files of medical images, once all of them are there. */
  private async sort(): Promise<void> {
    if (this.isSorting || !this.scans.length || this.queue.length || this.sending.size) return;
    this.isSorting = true;
    this.tell(true);
    const uris = this.scans;
    this.scans = [];
    const found = await this.import({ source: "scans", uris, tags: this.tags });
    if (found) {
      this.counts.added += found.created ?? 0;
      this.counts.updated += found.updated ?? 0;
      this.notes.push(...(found.notes ?? []), ...(found.errors ?? []).map((e) => e.message ?? ""));
      this.problem = found.problem;
    } else this.scans = uris;
    this.isSorting = false;
    void refreshItems();
    this.run();
  }

  /** Takes the files out of an archive, or adds to the items what a table says about them. */
  private async open(): Promise<void> {
    if (!this.packed.length || this.reading || !this.areAllHere) return;
    // Tables come last, because they can be about what is in the archives.
    const next = this.packed.find((e) => !e.isTable) ?? this.packed[0]!;
    const name = next.path.replace(/^.*\//, "");
    this.reading = name;
    this.tell(true);
    const { uri } = next.target!;
    const found = await this.import(
      next.isTable
        ? { source: "file", uri, rows_are: "descriptions" }
        : { source: "file", uri, tags: this.tags },
    );
    if (found) {
      this.packed = this.packed.filter((e) => e !== next);
      const { created = 0, updated = 0, notes = [], errors = [], skipped = {}, problem } = found;
      const said = [...notes];
      if (next.isTable) {
        this.read.push(next);
        said.unshift(problem ?? `it describes ${plural(updated, "item")}`);
      } else {
        if (problem) this.failed.push({ ...next, error: problem });
        this.counts.added += created;
        this.counts.updated += updated;
        const endings = Object.keys(skipped);
        if (endings.length) said.push(`files of these kinds are left out: ${endingsOf(endings)}`);
        said.push(...errors.map((e) => [e.key, e.message].filter(Boolean).join(": ")));
      }
      this.notes.push(...said.map((text) => `${name}: ${text}`));
    }
    this.reading = null;
    void refreshItems();
    this.run();
  }

  /** Runs an import on the server until it is over. Returns null when it could not begin. */
  private async import(
    body: Schemas["ScanImport"] | Schemas["FileImport"],
  ): Promise<Report | null> {
    let id = "";
    const isStarted = await this.ask(async () => {
      const { data } = await http.POST("/datasets/{dataset_id}/imports", {
        params: { path: { dataset_id: this.dataset.id } },
        body,
      });
      id = data!.id;
    });
    while (isStarted) {
      await wait(1000);
      const { data: job } = await http
        .GET("/jobs/{job_id}", { params: { path: { job_id: id } } })
        .catch(() => ({ data: undefined })); // the server goes on without this page
      if (!job || job.state === "queued" || job.state === "running") continue;
      const isDone = job.state === "succeeded";
      const problem = isDone ? null : (job.error ?? "The import was stopped");
      return { ...(job.result as Omit<Report, "problem"> | null), problem };
    }
    return null;
  }

  private soon: ReturnType<typeof setTimeout> | undefined;
  private addSoon(): void {
    this.soon ??= setTimeout(() => {
      this.soon = undefined;
      if (!this.isPaused) void this.add(true);
    }, 2000);
  }

  private tell(now = false): void {
    const at = Date.now();
    const { isFinished } = this;
    if (!now && !isFinished && at - this.lastTold < 200) return;
    this.lastTold = at;
    let sentBytes = this.doneBytes;
    for (const entry of this.sending.keys()) sentBytes += entry.sent;
    if (this.isWaiting || this.isPaused) this.samples = [];
    else this.samples.push([at, sentBytes]);
    while (this.samples.length > 2 && at - this.samples[0]![0] > 12_000) this.samples.shift();
    if (!engines.has(this.id)) return;
    if (isFinished) void this.passOn();
    const progress: Progress = {
      id: this.id,
      datasetId: this.dataset.id,
      datasetName: this.dataset.name,
      files: this.total.files,
      bytes: this.total.bytes,
      sentBytes,
      ...this.counts,
      isSorting: this.isSorting,
      hasScans: this.hasScans,
      reading: this.reading,
      notes: this.notes,
      failed: this.failed.map((e) => ({ path: e.path, error: e.error ?? "" })),
      state: isFinished
        ? "finished"
        : this.isPaused
          ? "paused"
          : this.isWaiting
            ? "waiting"
            : "running",
      problem: this.problem,
      left: timeLeft(this.samples, this.total.bytes),
    };
    useUploads.setState(({ uploads }) => ({
      uploads: uploads.some((u) => u.id === this.id)
        ? uploads.map((u) => (u.id === this.id ? progress : u))
        : [...uploads, progress],
    }));
  }
}

const isUnfinished = () => useUploads.getState().uploads.some((u) => u.state !== "finished");
window.addEventListener("beforeunload", (event) => {
  if (isUnfinished()) event.preventDefault();
});
window.addEventListener("online", () => {
  for (const u of useUploads.getState().uploads) if (u.state === "waiting") resumeUpload(u.id);
});
