/**
 * Conversations with two models that are not there. What can be said in one of them is known, with
 * the answers to it, from demo_talks.yaml of the server. They arrive bit by bit, as from a model.
 */
import { script } from "@/editor/talk/talk";
import type { Turn } from "@/editor/types";
import { opened } from "./decided";
import { recorded } from "./recording";
import { NEEDS_SERVER, on, Refused } from "./server";

interface Said {
  message: string;
  responses: { id: string; content: string }[];
}

const PIECE = 9; // characters
const PAUSE = 32; // ms between two pieces
/** The second answer begins later, as no two models are equally fast. */
const LATER = 10; // pieces

const OTHER = "No model is behind this demo, so it can only answer the suggested message.";
const AT_END =
  "The demo has no answer to another message. Say whether you got the help you wanted, and submit.";

/** What can be said about the topic of a task, one message after the other. */
async function knownFor(task: string): Promise<Said[] | undefined> {
  const talks = (await recorded("start")).talks as Record<string, Said[]>;
  return talks[String(opened.tasks.get(task)?.start.item.content?.topic)];
}

script.next = async (task, turn) => {
  const known = await knownFor(task);
  const message = known?.[turn]?.message ?? null;
  const note = known ? (message ? OTHER : AT_END) : `${NEEDS_SERVER}.`;
  return { message, note };
};

on("post", "/tasks/{task_id}/turns", async ({ ids: [id], body: { number, message } }) => {
  const { start } = opened.tasks.get(id!)!;
  const said = (await knownFor(id!))?.[number];
  if (said?.message !== message) throw new Refused(403, "not_in_demo", OTHER);
  const responses = said!.responses.map((r) => ({ ...r, state: "done" as const }));
  const created_at = new Date().toISOString();
  const turn: Turn = {
    message: said!.message,
    responses,
    chosen: null,
    rewritten: null,
    created_at,
  };
  // It is there when somebody leaves before all of it has arrived.
  start.turns = [...(start.turns ?? []).slice(0, number), turn];
  return arriving(turn);
});

/** The turn as its answers are being written. */
function arriving({ responses }: Turn): Response {
  const encoder = new TextEncoder();
  let timer = 0;
  const body = new ReadableStream<Uint8Array>({
    start(to) {
      const tell = (news: object) =>
        to.enqueue(encoder.encode(`data: ${JSON.stringify(news)}\n\n`));
      let at = 0;
      const open = new Set(responses);
      timer = window.setInterval(() => {
        for (const response of open) {
          const from = (at - LATER * responses.indexOf(response)) * PIECE;
          const text = response.content.slice(Math.max(from, 0), Math.max(from + PIECE, 0));
          if (text) tell({ id: response.id, at: from, text });
          if (from + PIECE < response.content.length) continue;
          tell({ response });
          open.delete(response);
        }
        at += 1;
        if (open.size) return;
        clearInterval(timer);
        to.enqueue(encoder.encode("data: [DONE]\n\n"));
        to.close();
      }, PAUSE);
    },
    cancel: () => clearInterval(timer),
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

on("delete", "/tasks/{task_id}/turns/{number}", ({ ids: [id, number] }) => {
  const { start } = opened.tasks.get(id!)!;
  start.turns = start.turns!.slice(0, Number(number));
  return undefined;
});

/** Goes on with the other answer, or with what somebody wrote in its place. */
on("put", "/tasks/{task_id}/turns/{number}", ({ ids: [id, number], body }) => {
  const { start } = opened.tasks.get(id!)!;
  start.turns = start.turns!.with(Number(number), { ...start.turns![Number(number)]!, ...body });
  return undefined;
});
