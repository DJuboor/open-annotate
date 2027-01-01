import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { leftOf, ObjectsWork } from "./work";

/** Has ten objects, gives them out in order, and remembers what was said about them. */
class FakeServer {
  said = new Map<string, string | null>();
  requests: string[] = [];
  gone = new Set<string>();
  /** Waits before it answers a decision, so that a test can do something in between. */
  hold: Promise<void> = Promise.resolve();
  answer = async (request: Request): Promise<Response> => {
    const body = await request.json();
    if (request.url.endsWith("/next")) {
      const left = Array.from({ length: 10 }, (_, i) => `o${i}`)
        .filter((id) => !this.said.get(id) && !body.besides.includes(id))
        .slice(0, body.limit);
      return Response.json(left.map((id) => ({ id, near: { url: `/${id}.jpg` } })));
    }
    await this.hold;
    this.requests.push(`${body.verdict} ${body.ids}`);
    const gone = body.ids.filter((id: string) => this.gone.has(id));
    for (const id of body.ids) this.said.set(id, body.verdict);
    return Response.json({ gone, at: "2027-01-01T10:00:00Z" });
  };
}

let server: FakeServer;
let work: ObjectsWork;
let late = 0;
beforeEach(async () => {
  server = new FakeServer();
  late = 0;
  vi.stubGlobal("fetch", server.answer);
  work = new ObjectsWork("p1", "car", 3, 100, (n) => {
    late += n;
  });
  await work.fill();
});
afterEach(() => work.close());

const ids = () => work.state.objects.map((o) => o.id);
const wrong = (...ids: string[]) => ({ ids, verdict: "wrong" as const, classId: null });
const right = (...ids: string[]) => ({ ids, verdict: "right" as const, classId: null });

it("moves the next objects up at once, and has another page before it is asked for", async () => {
  expect(ids()).toEqual(["o0", "o1", "o2", "o3", "o4", "o5"]);
  work.decide(wrong("o1"), right("o0", "o2"));
  expect(ids()).toEqual(["o3", "o4", "o5"]);
  await vi.waitFor(() => expect(ids()).toEqual(["o3", "o4", "o5", "o6", "o7", "o8"]));
  await work.send();
  expect(server.requests).toEqual(["wrong o1", "right o0,o2"]);
});

it("brings back what was decided, whether the server has it already or not", async () => {
  let go = () => {};
  server.hold = new Promise((done) => {
    go = done;
  });
  work.decide(wrong("o1"));
  work.decide(right("o0"));
  expect(work.undo()).toBe(0); // it is not sent yet, so nobody hears of it
  expect(work.undo()).toBe(1); // this is on its way
  expect(ids().slice(0, 3)).toEqual(["o0", "o1", "o2"]);
  go();
  await vi.waitFor(() => expect(server.requests).toEqual(["wrong o1", "null o1"]));
  expect(server.said.get("o1")).toBeNull();
  expect(work.undo()).toBeNull();
});

it("says how many are left without asking, and which came too late", async () => {
  server.gone.add("o1");
  work.decide(right("o0"), wrong("o1", "o2"));
  expect(leftOf(10, "2027-01-01T09:00:00Z", work.state)).toBe(7);
  await vi.waitFor(() => expect(server.requests).toHaveLength(2));
  await vi.waitFor(() => expect(work.state.sending).toBe(0));
  expect(late).toBe(1);
  expect(leftOf(10, "2027-01-01T09:00:00Z", work.state)).toBe(8);
  expect(leftOf(8, "2027-01-01T11:00:00Z", work.state)).toBe(8); // these numbers have it
});
