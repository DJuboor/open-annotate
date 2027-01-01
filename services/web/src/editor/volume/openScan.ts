/**
 * A scan that a connected model keeps open, to outline things in it on all slices at once. People
 * point at a thing and then at what is wrong, and the slices that changed come back. The model
 * forgets a scan that nobody used for a while. Then it is opened again with what was pointed at.
 */
import { createStore } from "zustand/vanilla";
import { ApiError, http, type Schemas } from "@/api/client";
import { messageOf } from "@/ui";
import type { Payloads } from "../types";

export type Mark = Schemas["Mark"];
/** What belongs to the thing on each slice. */
export type Solid = ReadonlyMap<number, Payloads["mask"]>;

export class OpenScan {
  readonly store = createStore<{
    phase: "closed" | "opening" | "ready" | "failed";
    error: string | null;
    /** The model thinks about a mark. */
    asking: boolean;
  }>()(() => ({ phase: "closed", error: null, asking: false }));
  private id: string | null = null;
  private marks: Mark[] = [];
  private solid: Solid = new Map();
  /** One request at a time, in the order in which they were asked for. */
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly taskId: string,
    private readonly modelId: string,
  ) {}

  /** Gets the model ready. Nothing happens when it is already. */
  start(): void {
    if (this.store.getState().phase === "opening") return;
    void this.inTurn(() => this.open()).catch(() => {});
  }

  mark(mark: Mark): Promise<Solid> {
    return this.asking(async () => {
      await this.open();
      this.take(await this.ask(mark));
      this.marks.push(mark);
      return this.solid;
    });
  }

  /** Takes the last mark back. */
  undo(): Promise<Solid> {
    return this.asking(async () => {
      const isOpen = this.id !== null;
      this.marks.pop();
      await this.open();
      if (!isOpen) return this.solid; // what was opened again never heard of that mark
      const { data } = await http.POST("/tasks/{task_id}/scan-sessions/{session_id}/undo", this.at);
      this.take(data!);
      return this.solid;
    });
  }

  /** Forgets what was pointed at. Another thing comes next. */
  clear(): Promise<void> {
    return this.inTurn(async () => {
      if (!this.marks.length) return;
      this.marks = [];
      this.solid = new Map();
      if (!this.id) return;
      await http
        .POST("/tasks/{task_id}/scan-sessions/{session_id}/clear", this.at)
        .catch(() => this.forget()); // it is opened anew instead
    });
  }

  close(): void {
    void this.inTurn(async () => {
      if (this.id) await http.DELETE("/tasks/{task_id}/scan-sessions/{session_id}", this.at);
      this.forget();
    }).catch(() => {});
  }

  private get at() {
    return {
      params: {
        path: { task_id: this.taskId, session_id: this.id! },
        query: { model_connection_id: this.modelId },
      },
    };
  }

  private async open(): Promise<void> {
    if (this.id) return;
    this.store.setState({ phase: "opening", error: null });
    try {
      const { data } = await http.POST("/tasks/{task_id}/scan-sessions", {
        params: { path: { task_id: this.taskId } },
        body: { model_connection_id: this.modelId },
      });
      this.id = data!.id;
      this.solid = new Map();
      for (const mark of this.marks) this.take(await this.ask(mark));
      this.store.setState({ phase: "ready" });
    } catch (error) {
      this.forget();
      this.store.setState({ phase: "failed", error: messageOf(error) });
      throw error;
    }
  }

  private async ask(mark: Mark): Promise<Schemas["Outlined"]> {
    const path = "/tasks/{task_id}/scan-sessions/{session_id}/marks";
    const { data } = await http.POST(path, { ...this.at, body: mark });
    return data!;
  }

  private take({ slices }: Schemas["Outlined"]): void {
    const solid = new Map(this.solid);
    for (const { slice, mask } of slices)
      if (mask) solid.set(slice, mask as unknown as Payloads["mask"]);
      else solid.delete(slice);
    this.solid = solid;
  }

  private forget(): void {
    this.id = null;
    this.store.setState({ phase: "closed" });
  }

  /** Asks the model, once more when it did not have the scan open any longer. */
  private asking(ask: () => Promise<Solid>): Promise<Solid> {
    return this.inTurn(async () => {
      this.store.setState({ asking: true });
      const marks = [...this.marks];
      try {
        return await ask();
      } catch (error) {
        if (!(error instanceof ApiError && error.code === "scan_closed")) throw error;
        this.forget();
        this.marks = marks;
        return await ask();
      } finally {
        this.store.setState({ asking: false });
      }
    });
  }

  private inTurn<Answer>(step: () => Promise<Answer>): Promise<Answer> {
    const next = this.last.then(step);
    this.last = next.catch(() => {});
    return next;
  }
}
