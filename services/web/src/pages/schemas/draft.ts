/**
 * The draft of a label schema while somebody works on it: undo, saving by itself, and what other
 * people do to it at the same time. A save names the draft it started from; when that is no
 * longer the one the server has, both changes are put together (see merge.ts), and where they
 * clash nothing is saved until somebody decides.
 */
import { createContext, use } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { ApiError, http, refresh, type Schemas } from "@/api/client";
import { toast } from "@/ui";
import { complete, type Full, type Part } from "./edits";
import { type Clash, merge, same, taking } from "./merge";

export type Detail = Schemas["OntologyDetail"];
export type Problem = Schemas["FieldError"];
export type Saving = "saved" | "unsaved" | "saving" | "offline" | "refused";

export interface DraftState {
  schema: Full;
  /** What the server knows about it, as of the last save. */
  detail: Detail;
  /** What has to be corrected before publishing. */
  problems: Problem[];
  saving: Saving;
  error: string | null;
  /** Somebody else changed the same things. Nothing is saved until this is decided. */
  clash: { who: string; clashes: Clash[] } | null;
  /** What somebody else did in the meantime, which is part of the draft now. */
  news: { who: string; what: string[] } | null;
  canUndo: boolean;
  canRedo: boolean;
}

const QUIET = 600; // saves this long after the last change
const LOOK = 12_000; // asks this often whether somebody else changed it
const MERGE = 1_500; // changes with the same key this close together are one step to undo

const contentsOf = (detail: Detail): Full => complete(detail.draft ?? detail.latest?.label_schema);

export class DraftSession {
  readonly store;
  /** Ids that labels or other people may use already, so they never follow a new name. */
  published: ReadonlySet<string>;
  private base: Full;
  private undoSteps: Full[] = [];
  private redoSteps: Full[] = [];
  private lastMerge: { key: string; at: number } | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private flushing: Promise<void> | null = null;

  constructor(
    detail: Detail,
    readonly readOnly: boolean,
  ) {
    this.base = contentsOf(detail);
    this.published = new Set([this.base, complete(detail.latest?.label_schema)].flatMap(idsBelow));
    this.store = createStore<DraftState>()(() => ({
      schema: this.base,
      detail,
      problems: detail.problems,
      saving: "saved",
      error: null,
      clash: null,
      news: null,
      canUndo: false,
      canRedo: false,
    }));
  }

  /** Looks for changes of others until the function that it returns is called, which saves. */
  open(): () => void {
    const looking = setInterval(this.look, LOOK);
    window.addEventListener("focus", this.look);
    document.addEventListener("visibilitychange", this.leaving);
    window.addEventListener("beforeunload", this.warn);
    return () => {
      clearInterval(looking);
      window.removeEventListener("focus", this.look);
      document.removeEventListener("visibilitychange", this.leaving);
      window.removeEventListener("beforeunload", this.warn);
      void this.flush().then(() => refresh("/orgs/{org_id}/ontologies"));
    };
  }

  get schema(): Full {
    return this.store.getState().schema;
  }

  private set(part: Partial<DraftState>): void {
    this.store.setState(part);
  }

  private get dirty(): boolean {
    return this.schema !== this.base && !same(this.schema, this.base);
  }

  // --- Changing it -----------------------------------------------------------------------------

  /**
   * One step to undo.
   *
   * @param key Changes in quick succession with the same key are one step, such as typing a name.
   */
  change(edit: (schema: Full) => Full, key?: string): void {
    const before = this.schema;
    const after = this.readOnly ? before : edit(before);
    if (after === before) return;
    const now = Date.now();
    const goesOn = key && this.lastMerge?.key === key && now - this.lastMerge.at < MERGE;
    if (!goesOn) this.undoSteps = [...this.undoSteps.slice(-299), before];
    this.lastMerge = key ? { key, at: now } : null;
    this.redoSteps = [];
    this.show(after);
  }

  /** Changes entries of one list. */
  update<P extends Part>(
    part: P,
    ids: ReadonlySet<string> | string,
    edit: (thing: Full[P][number]) => Full[P][number],
    key?: string,
  ): void {
    const has = (id: string) => (typeof ids === "string" ? ids === id : ids.has(id));
    this.change((schema) => {
      const list = schema[part] as Full[P][number][];
      return { ...schema, [part]: list.map((t) => (has(t.id) ? edit(t) : t)) };
    }, key);
  }

  undo(): void {
    const step = this.undoSteps.pop();
    if (!step) return;
    this.redoSteps.push(this.schema);
    this.lastMerge = null;
    this.show(step);
  }

  /** Takes back the change just made, for a message whose button stays while people go on. */
  get undoLast(): { label: string; run: () => void } {
    const after = this.schema;
    const run = () => {
      if (this.schema === after) this.undo();
      else toast("Other changes came after it. The arrow at the top goes back step by step");
    };
    return { label: "Undo", run };
  }

  redo(): void {
    const step = this.redoSteps.pop();
    if (!step) return;
    this.undoSteps.push(this.schema);
    this.lastMerge = null;
    this.show(step);
  }

  private show(schema: Full): void {
    this.set({
      schema,
      canUndo: this.undoSteps.length > 0,
      canRedo: this.redoSteps.length > 0,
      saving: "unsaved",
    });
    this.schedule(QUIET);
  }

  // --- Saving ----------------------------------------------------------------------------------

  private schedule(delay: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), delay);
  }

  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.flushing ??= this.save().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async save(): Promise<void> {
    while (this.dirty && !this.store.getState().clash) {
      const sent = this.schema;
      this.set({ saving: "saving" });
      try {
        const { data } = await http.PATCH("/ontologies/{ontology_id}", {
          params: { path: { ontology_id: this.store.getState().detail.id } },
          body: { draft: sent, base_revision: this.store.getState().detail.revision },
          keepalive: document.visibilityState === "hidden",
        });
        this.base = sent;
        this.set({ detail: data!, problems: data!.problems, error: null });
      } catch (error) {
        if (error instanceof ApiError && error.code === "draft_changed") {
          if (await this.pull()) continue;
          return;
        }
        const refused = error instanceof ApiError && error.status >= 400 && error.status < 500;
        this.set({
          saving: refused ? "refused" : "offline",
          error: error instanceof Error ? error.message : String(error),
        });
        if (!refused) this.schedule(4_000);
        return;
      }
    }
    if (!this.dirty && this.store.getState().saving !== "saved") this.set({ saving: "saved" });
  }

  /** Brings in what somebody else saved. */
  private async pull(): Promise<boolean> {
    try {
      const { data } = await http.GET("/ontologies/{ontology_id}", {
        params: { path: { ontology_id: this.store.getState().detail.id } },
      });
      this.receive(data!);
      return true;
    } catch {
      this.set({ saving: "offline", error: "The server cannot be reached" });
      this.schedule(4_000);
      return false;
    }
  }

  receive(detail: Detail): void {
    const now = this.store.getState();
    const theirs = contentsOf(detail);
    const mine = detail.revision === now.detail.revision;
    const used = [complete(detail.latest?.label_schema), ...(mine ? [] : [theirs])];
    this.published = new Set([...this.published, ...used.flatMap(idsBelow)]);
    if (mine) return this.set({ detail });
    const { schema, clashes, news } = merge(this.base, now.schema, theirs);
    const who = detail.changed_by?.name ?? "Somebody";
    this.base = theirs;
    // Going back to a step from before would take their changes away again.
    this.undoSteps = [];
    this.redoSteps = [];
    this.set({
      schema,
      detail,
      problems: detail.problems,
      clash: clashes.length ? { who, clashes } : null,
      news: news.length ? { who, what: news } : now.news,
      canUndo: false,
      canRedo: false,
    });
  }

  /** Settles what two people did to the same thing. */
  decide(whose: "mine" | "theirs"): void {
    const { clash, schema } = this.store.getState();
    if (!clash) return;
    this.set({ clash: null });
    if (whose === "theirs") this.show(taking(schema, clash.clashes));
    else this.show(schema);
  }

  /** Asks the server for what it has now, such as after publishing. */
  async reload(): Promise<void> {
    await this.pull();
  }

  /** What the latest version holds. */
  get latest(): Full {
    return complete(this.store.getState().detail.latest?.label_schema);
  }

  /** Its name or description, which have no draft and are saved already. */
  described(part: Partial<Pick<Detail, "name" | "description">>): void {
    this.set({ detail: { ...this.store.getState().detail, ...part } });
  }

  dismissNews(): void {
    this.set({ news: null });
  }

  private readonly look = (): void => {
    if (document.visibilityState === "visible" && !this.flushing && !this.store.getState().clash)
      void http
        .GET("/ontologies/{ontology_id}", {
          params: { path: { ontology_id: this.store.getState().detail.id } },
        })
        .then(({ data }) => {
          if (!this.flushing) this.receive(data!);
        })
        .catch(() => {}); // the next save says so when the server is gone
  };

  private readonly leaving = (): void => {
    if (document.visibilityState === "hidden" && this.dirty) void this.flush();
  };

  private readonly warn = (event: BeforeUnloadEvent): void => {
    if (this.dirty) event.preventDefault();
  };
}

/** Ids of classes, questions and relations, and of what is in them as "class/attribute/option". */
function idsBelow({ classes, questions, relations }: Full): string[] {
  const ids = new Set<string>();
  for (const thing of [...classes, ...questions, ...relations]) ids.add(thing.id);
  for (const c of classes) {
    for (const p of c.skeleton?.points ?? []) ids.add(`${c.id}/${p.id}`);
    for (const a of c.attributes ?? []) {
      ids.add(`${c.id}/${a.id}`);
      for (const o of a.options ?? []) ids.add(`${c.id}/${a.id}/${o.id}`);
    }
  }
  for (const q of questions) for (const o of q.options ?? []) ids.add(`${q.id}/${o.id}`);
  return [...ids];
}

/** The published ids below one path, such as those of the options of a question. */
export function publishedBelow(all: ReadonlySet<string>, path: string): Set<string> {
  const below = [...all].filter((id) => id.startsWith(`${path}/`));
  return new Set(below.map((id) => id.slice(path.length + 1)).filter((id) => !id.includes("/")));
}

const DraftContext = createContext<DraftSession | null>(null);
export const DraftProvider = DraftContext;

export function useDraft(): DraftSession {
  const draft = use(DraftContext);
  if (!draft) throw new Error("useDraft works only inside the designer");
  return draft;
}

export const useDraftState = <T>(select: (state: DraftState) => T): T =>
  useStore(useDraft().store, select);

/** What is wrong at a place, such as "classes.3", and in everything inside of it. */
export function problemsAt(problems: Problem[], path: string): Problem[] {
  return problems.filter((p) => p.path === path || p.path.startsWith(`${path}.`));
}
