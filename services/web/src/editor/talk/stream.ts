/** Answers on their way from the server: reading its events, and putting them into a turn. */
import type { Turn } from "../types";

type Response = Turn["responses"][number];
export type News =
  /** The characters of an answer from `at` on. */
  | { id: string; at: number; text: string; thinks?: boolean }
  /** An answer that is complete, or has failed. */
  | { response: Response };

/** Reads server-sent events until the last one. Raises an error when the stream breaks off. */
export async function* eventsIn(stream: ReadableStream<Uint8Array>): AsyncGenerator<News> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error("The connection broke off");
      text += decoder.decode(value, { stream: true });
      const events = text.split("\n\n");
      text = events.pop()!;
      for (const event of events) {
        if (!event.startsWith("data: ")) continue; // a sign of life
        const data = event.slice("data: ".length);
        if (data === "[DONE]") return;
        yield JSON.parse(data);
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export function withNews(turn: Turn, news: News): Turn {
  const id = "response" in news ? news.response.id : news.id;
  const next = (r: Response): Response =>
    "response" in news
      ? news.response
      : { id, state: "writing", content: r.content.slice(0, news.at) + news.text };
  return { ...turn, responses: turn.responses.map((r) => (r.id === id ? next(r) : r)) };
}
