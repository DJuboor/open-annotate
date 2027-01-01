/**
 * A conversation with models, as the person who holds it sees it. The server asks the models and
 * keeps what they write; this follows along, and starts over when the connection breaks. What
 * somebody typed stays in the browser until the server has it.
 */
import { createStore } from "zustand/vanilla";
import { ApiError, http } from "@/api/client";
import type { EditorSession } from "../session";
import { isWriting } from "../turns";
import type { Turn } from "../types";
import { newTurn } from "./parts";
import { eventsIn, type News, withNews } from "./stream";

/** What can be said next, where nothing else gets an answer. null when nothing does. */
export interface Suggested {
  message: string | null;
  /** Says so, once something else is in the field. */
  note: string;
}
/** The demo on the public site has no models, and says here what it has answers to. */
export const script: { next?: (task: string, turn: number) => Promise<Suggested> } = {};

export interface TalkState {
  turns: Turn[];
  /** Ids of answers whose model still thinks, and has written nothing. */
  thinking: ReadonlySet<string>;
  /** What somebody has typed and not sent. */
  draft: string;
  suggested: Suggested | null;
  /** The message is on its way to the server. */
  sending: boolean;
  /** There is no connection right now. It goes on by itself. */
  offline: boolean;
  /** Why the last message could not be sent. */
  problem: string | null;
  /** The better answer that somebody is writing in place of a model's. */
  rewriting: string | null;
}

const RETRY = [1_000, 2_000, 4_000, 8_000, 15_000];
const NOTHING: ReadonlySet<string> = new Set();

export class Talk {
  readonly store;
  private readonly task: string;
  private closing = new AbortController();
  private readonly key: string;

  constructor(
    readonly session: EditorSession,
    /** How many models answer each message. */
    private readonly answers: number,
  ) {
    const { workspace, readOnly } = session.state;
    const turns = workspace.turns ?? [];
    this.task = workspace.task.id;
    this.key = `oa-talk-${workspace.work?.id}`;
    const kept = readOnly ? null : localStorage.getItem(this.key);
    this.store = createStore<TalkState>()(() => ({
      turns,
      thinking: NOTHING,
      // The server has it already when the page was closed right after sending it.
      draft: kept === turns.at(-1)?.message ? "" : (kept ?? ""),
      suggested: null,
      sending: false,
      offline: false,
      problem: null,
      rewriting: readOnly ? null : localStorage.getItem(this.rewritingKey(turns.length)),
    }));
  }

  /** What has to be finished before the conversation can be submitted, besides answers. */
  private unfinished(): string | undefined {
    const { rewriting, turns, draft, suggested } = this.state;
    if (rewriting !== null) return "Save your better answer first";
    if (turns.some(isWriting)) return "Wait until all answers are complete";
    const isOwn = draft.trim() && draft.trim() !== suggested?.message;
    return isOwn ? "Send the message that you wrote, or delete it" : undefined;
  }

  private rewritingKey = (turns: number): string => `${this.key}-${turns}`;

  get state(): TalkState {
    return this.store.getState();
  }

  /** Goes on with answers that were being written, or asks for those to the item's last message. */
  start(): void {
    this.closing = new AbortController();
    this.session.beforeSubmit = async () => {
      const message = this.unfinished();
      return message ? [{ annotation_id: null, field: "turns", message }] : undefined;
    };
    const { turns } = this.state;
    const { item, work } = this.session.state.workspace;
    if (this.session.state.readOnly || work?.stage !== "annotate") return;
    void this.suggest();
    const asked = item.content?.messages as { role: string }[] | undefined;
    if (!turns.length && asked?.at(-1)?.role === "user") void this.ask(null);
    else if (turns.length && isWriting(turns.at(-1)!)) void this.follow(turns.length - 1);
  }

  close(): void {
    this.closing.abort();
    this.session.beforeSubmit = null;
  }

  /** Puts into the field what can be said next, unless somebody has begun to write. */
  private async suggest(): Promise<void> {
    const { signal } = this.closing;
    const number = this.state.turns.length;
    const suggested = await script.next?.(this.task, number);
    if (!suggested || signal.aborted || number !== this.state.turns.length) return;
    this.store.setState({ suggested });
    if (!this.state.draft.trim()) this.takeSuggested();
  }
  takeSuggested(): void {
    this.type(this.state.suggested?.message ?? "");
  }

  type(draft: string): void {
    this.store.setState({ draft, problem: null });
    if (draft) localStorage.setItem(this.key, draft);
    else localStorage.removeItem(this.key);
  }

  /** Keeps what somebody writes in place of an answer. null ends it. */
  rewrite(rewriting: string | null): void {
    this.store.setState({ rewriting });
    const key = this.rewritingKey(this.state.turns.length);
    if (rewriting === null) localStorage.removeItem(key);
    else localStorage.setItem(key, rewriting);
  }

  async send(): Promise<void> {
    const text = this.state.draft.trim();
    if (text && !this.state.sending) await this.ask(text);
  }

  /** Sends a message, or null for the answers to the last one of the item. */
  private async ask(message: string | null): Promise<void> {
    const number = this.state.turns.length;
    const turn = newTurn(message, this.answers);
    this.store.setState((s) => ({
      turns: [...s.turns, turn],
      draft: "",
      suggested: null,
      sending: true,
      problem: null,
    }));
    try {
      // The server looks at the judgments before it lets a conversation go on.
      while (!(await this.session.flush(true))) {
        if (this.session.state.save !== "offline") throw this.session.state.saveError;
        await this.wait(0);
      }
      const path = { task_id: this.task };
      const body = { number, message };
      await this.follow(number, () =>
        http.POST("/tasks/{task_id}/turns", {
          params: { path },
          body,
          parseAs: "stream",
          signal: this.closing.signal,
        }),
      );
    } catch (error) {
      if (this.closing.signal.aborted) return;
      this.show(this.state.turns.slice(0, number));
      this.store.setState((s) => ({ draft: s.draft || (message ?? ""), problem: wordsOf(error) }));
    } finally {
      this.store.setState({ sending: false, offline: false });
    }
    void this.suggest();
  }

  /** Asks a model again that failed. The other answers stay. */
  async again(response: string): Promise<void> {
    const number = this.state.turns.length - 1;
    const path = { task_id: this.task, number, response_id: response };
    this.apply(number, { id: response, at: 0, text: "" });
    try {
      await this.follow(number, () =>
        http.POST("/tasks/{task_id}/turns/{number}/responses/{response_id}/again", {
          params: { path },
          parseAs: "stream",
          signal: this.closing.signal,
        }),
      );
    } catch (error) {
      if (!this.closing.signal.aborted) this.store.setState({ problem: wordsOf(error) });
    }
  }

  /**
   * Shows the answers of a turn while they are written, until all of them are complete. When the
   * connection breaks it asks again, which the server understands.
   */
  private async follow(number: number, open = () => this.watch(number)): Promise<void> {
    for (let failures = 0; ; failures++) {
      try {
        const { data } = await open();
        this.store.setState({ sending: false, offline: false });
        if (number === this.state.turns.length - 1 && !this.state.draft)
          localStorage.removeItem(this.key);
        for await (const news of eventsIn(data as unknown as ReadableStream<Uint8Array>)) {
          this.apply(number, news);
          failures = 0;
        }
        return;
      } catch (error) {
        const isGone = error instanceof ApiError && error.status > 0 && error.status < 500;
        if (isGone || this.closing.signal.aborted) throw error;
        await this.wait(failures);
      }
    }
  }

  private watch(number: number) {
    return http.GET("/tasks/{task_id}/turns/{number}", {
      params: { path: { task_id: this.task, number } },
      parseAs: "stream",
      signal: this.closing.signal,
    });
  }

  private async wait(failures: number): Promise<void> {
    this.store.setState({ offline: true });
    await new Promise((go) => setTimeout(go, RETRY[Math.min(failures, RETRY.length - 1)]));
    this.closing.signal.throwIfAborted();
  }

  private apply(number: number, news: News): void {
    const turn = this.state.turns[number];
    if (!turn) return;
    const turns = this.state.turns.with(number, withNews(turn, news));
    const thinking = new Set(this.state.thinking);
    if ("response" in news) thinking.delete(news.response.id);
    else if (news.thinks) thinking.add(news.id);
    else thinking.delete(news.id);
    this.store.setState({ turns, thinking });
    // What is left to do depends on answers that are complete, and not on every word.
    if ("response" in news) this.session.setTurns(turns);
  }

  private show(turns: Turn[]): void {
    this.store.setState({ turns, thinking: NOTHING });
    this.session.setTurns(turns);
  }

  /** Takes back the last message, and puts its words into the field again. */
  async takeBack(): Promise<void> {
    const { turns } = this.state;
    const number = turns.length - 1;
    const { message } = turns[number]!;
    await this.session.flush();
    await http.DELETE("/tasks/{task_id}/turns/{number}", {
      params: { path: { task_id: this.task, number } },
    });
    const place = new RegExp(`^turns/${number}(/|$)`);
    this.rewrite(null);
    this.session.forget((l) => l.kind === "answer" && place.test(l.data.target ?? ""));
    this.show(turns.slice(0, number));
    // What somebody has begun to write since then comes after it.
    const { draft, suggested } = this.state;
    const begun = draft.trim() === suggested?.message ? "" : draft;
    if (message) this.type([message, begun].filter(Boolean).join("\n\n"));
    await this.suggest();
  }

  /** Goes on with an answer, or with better words in its place. */
  async choose(chosen: string | null, rewritten: string | null = null): Promise<void> {
    const { turns } = this.state;
    const number = turns.length - 1;
    await http.PUT("/tasks/{task_id}/turns/{number}", {
      params: { path: { task_id: this.task, number } },
      body: { chosen, rewritten },
    });
    this.show(this.state.turns.with(number, { ...turns[number]!, chosen, rewritten }));
  }
}

const wordsOf = (error: unknown): string =>
  error instanceof Error ? error.message : "Your message could not be sent. Try it again";
