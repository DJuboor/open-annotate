/**
 * Changes that the server does not have yet, kept in the browser (IndexedDB), so that a crash,
 * a closed tab or a lost connection never costs anybody their work.
 */
import type { Label, Stage } from "./types";

/** By label id; null means the label was deleted. */
export type Changes = Map<string, Label | null>;

/** The work is done, and only the connection was missing to tell the server. See later.ts. */
export interface Finish {
  /** Who did it: the id of the person. */
  by: string;
  /** The name of the item, to say which one it was. */
  name: string;
  active_ms: number;
}

export interface Entry {
  /** Whose work on which task: the id of the assignment. */
  id: string;
  taskId: string;
  stage: Stage;
  changes: Changes;
  finish?: Finish | null;
  savedAt: number;
}

const STORE = "unsaved";
const KEEP = 30 * 86_400_000;

let opened: Promise<IDBDatabase> | null = null;

function database(): Promise<IDBDatabase> {
  opened ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("openannotate", 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "id" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return opened;
}

async function run<T>(
  mode: IDBTransactionMode,
  act: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await database();
  return new Promise((resolve, reject) => {
    const request = act(db.transaction(STORE, mode).objectStore(STORE));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** What is still to be written, by entry. Only the newest state of an entry matters. */
const waiting = new Map<string, Entry | null>();
let writing: Promise<void> | null = null;

/** One queue for all tasks, so a task that is closed and opened again keeps the right order. */
async function drain(): Promise<void> {
  for (const [id, entry] of waiting) {
    waiting.delete(id);
    try {
      if (entry) await run("readwrite", (s) => s.put(entry));
      else await run("readwrite", (s) => s.delete(id));
    } catch {
      // Private windows may have no storage. Saving to the server still works.
    }
  }
}

/** The journal of one person's work on one task. */
export class Journal {
  constructor(
    private readonly id: string,
    private readonly taskId: string,
    private readonly stage: Stage,
  ) {}

  async read(): Promise<Pick<Entry, "changes" | "finish">> {
    await writing;
    try {
      const entry = await run<Entry | undefined>("readonly", (s) => s.get(this.id));
      return entry ?? { changes: new Map() };
    } catch {
      return { changes: new Map() };
    }
  }

  /** Replaces what is kept. Nothing left to save or to finish removes the entry. */
  write(changes: Changes, finish: Finish | null = null): Promise<void> {
    const entry = {
      id: this.id,
      taskId: this.taskId,
      stage: this.stage,
      changes: new Map(changes),
      finish,
      savedAt: Date.now(),
    };
    waiting.set(this.id, changes.size || finish ? entry : null);
    writing ??= drain().finally(() => {
      writing = null;
    });
    return writing;
  }
}

/** Work on tasks that never reached the server. What nobody could save for a month is forgotten. */
export async function leftBehind(): Promise<Entry[]> {
  await writing;
  try {
    const entries = await run<Entry[]>("readonly", (s) => s.getAll());
    const old = entries.filter((e) => !e.finish && Date.now() - e.savedAt > KEEP);
    for (const { id } of old) await run("readwrite", (s) => s.delete(id));
    return entries.filter((e) => !old.includes(e));
  } catch {
    return [];
  }
}
