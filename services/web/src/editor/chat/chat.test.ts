import { describe, expect, it } from "vitest";
import { comparedInWords, comparisons } from "@/lib/labels";
import { missing } from "../required";
import type { EditorSession } from "../session";
import type { Question } from "../types";
import {
  asShown,
  comparedIn,
  needsList,
  partsOf,
  readContent,
  resultOf,
  stepsOf,
  turned,
} from "./content";
import { difference } from "./diff";
import { Flow, flagOf } from "./flow";
import { formatted, pieces } from "./markdown";
import { scoreOf } from "./score";

const cut = (text: string, ranges: [number, number][]) => ranges.map(([a, b]) => text.slice(a, b));

describe("the order of responses", () => {
  it("is the one of the server, and the first response of the item keeps its meaning", () => {
    const content = readContent({ responses: [{ id: "old" }, { id: "new" }] });
    const order = asShown(content.responses, ["new", "old"]);
    expect(order.map((r) => r.id)).toEqual(["new", "old"]);
    expect(comparedIn(content, order)).toEqual(["B", "A"]);
  });

  it("does not change what a stored preference means", () => {
    // The first response of the item stands at the right, as B. The person prefers B by a lot.
    expect(turned(3, ["B", "A"])).toBe(-3);
    expect(comparedInWords({ max: 3 }, -3, ["B", "A"])).toBe("B is much better");
    expect(turned(3, ["A", "B"])).toBe(3);
    expect(Object.is(turned(0, ["B", "A"]), 0)).toBe(true);
  });
});

describe("the steps of a comparison", () => {
  it("are as many as the question has, with a tie only where it allows one", () => {
    expect(comparisons({})).toEqual([-3, -2, -1, 0, 1, 2, 3]);
    expect(comparisons({ max: 1, tie: false })).toEqual([-1, 1]);
    const said = comparisons({ max: 2 }).map((v) => comparedInWords({ max: 2 }, v, ["A", "B"]));
    expect(said.slice(0, 3)).toEqual([
      "A is clearly better",
      "A is slightly better",
      "Equally good",
    ]);
  });
});

describe("parts of a trace", () => {
  const call = (id: string) => ({ id, function: { name: "look" } });
  const content = readContent({
    messages: [
      { role: "user", content: "Go" },
      { role: "assistant", tool_calls: [call("x"), call("y")] },
      { role: "tool", tool_call_id: "y", content: "second" },
      { role: "tool", tool_call_id: "x", content: "first" },
      { role: "assistant", content: "Done" },
    ],
  });

  it("keeps results with their calls and counts messages like the server", () => {
    const steps = stepsOf(content.messages);
    expect(steps.map((s) => s.index)).toEqual([0, 1, 4]);
    expect(resultOf(steps[1]!, 0)?.message.content).toBe("first");
    const question = { id: "ok", title: "OK?", type: "boolean", scope: "message" } as Question;
    const asked = partsOf(content, [], [question]).flatMap((p) => p.questions.map((q) => q.target));
    expect(asked).toEqual(["messages/1", "messages/4"]);
  });
});

describe("a long chat", () => {
  const messages = Array.from({ length: 18 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: "And then?",
  }));
  it("has a list of its steps, unless they are short and read as one text", () => {
    expect(needsList(readContent({ messages }))).toBe(false);
    const called = { role: "tool", content: "9:00" };
    expect(needsList(readContent({ messages: [...messages, called] }))).toBe(true);
    expect(needsList(readContent({ messages: [...messages.slice(0, 3), called] }))).toBe(false);
    const long = messages.map((m) => ({ ...m, content: "And then? ".repeat(90) }));
    expect(needsList(readContent({ messages: long }))).toBe(true);
  });
});

describe("what is asked about a chat", () => {
  const of = (scope: string) => ({ id: scope, title: scope, type: "boolean", scope }) as Question;
  const content = readContent({
    messages: [{ role: "assistant", content: "Hello" }],
    responses: [{ id: "a" }, { id: "b" }],
    context: [{ text: "Rules" }],
  });
  const kinds = (...questions: Question[]) =>
    partsOf(content, content.responses, questions)
      .filter((p) => p.questions.length)
      .map((p) => p.id);
  it("comes in the order of the label schema, after the questions about messages", () => {
    const [first, second] = ["responses/a", "responses/b"];
    expect(kinds(of("item"), of("response"))).toEqual(["item", first, second]);
    expect(kinds(of("response"), of("item"))).toEqual([first, second, "item"]);
    expect(kinds(of("item"), of("context"), of("message"))).toEqual([
      "messages/0",
      "item",
      "context/0",
    ]);
  });
});

describe("where one text shows at a time", () => {
  it("keeps the response that was read, whatever is judged in between", () => {
    const content = readContent({
      responses: [{ id: "a" }, { id: "b" }],
      context: [{ text: "Rules" }],
    });
    const questions = [
      { id: "ok", title: "OK?", type: "boolean", scope: "response" },
      { id: "best", title: "Best?", type: "preference" },
    ] as Question[];
    const parts = partsOf(content, content.responses, questions);
    const session = { state: { labels: new Map() } } as unknown as EditorSession;
    const flow = new Flow(session, parts, parts);
    const shown = () => {
      const { response, documents } = flow.store.getState();
      return documents ? "documents" : response;
    };
    expect(shown()).toBe("responses/a");
    flow.read("responses/b");
    expect(flow.store.getState().move, "reading moves no page").toBe(0);
    flow.goTo("item");
    expect(shown()).toBe("responses/b");
    flow.showDocuments(true);
    expect(shown()).toBe("documents");
    flow.goTo("responses/a");
    expect(shown()).toBe("responses/a");
  });
});

describe("a question that stops at the first mistake", () => {
  const grade = {
    id: "grade",
    title: "Does it help?",
    type: "rating",
    scope: "message",
    required: true,
    min: -1,
    max: 1,
    stop_after: [-1],
  } as Question;
  const end = { id: "end", title: "How does it end?", type: "boolean", required: true } as Question;
  const messages = [
    { role: "user", content: "2 + 2 * 2?" },
    ...["one", "two", "three"].map((content) => ({ role: "assistant", content })),
  ];
  const content = readContent({ messages });
  const start = () => {
    const state = { labels: new Map() };
    const answer = (id: string, value: unknown, target?: string) => {
      const key = `${id}@${target}`;
      const labels = new Map(state.labels);
      if (value == null) labels.delete(key);
      else labels.set(key, { id: key, kind: "answer", class_id: id, data: { value, target } });
      state.labels = labels;
    };
    const parts = partsOf(content, [], [grade, end]);
    const flow = new Flow({ state, answer } as unknown as EditorSession, parts, parts);
    return { flow, asked: () => flow.asked?.key };
  };

  it("goes on to what comes after the steps, and shows where it ended", () => {
    const { flow, asked } = start();
    expect(asked()).toBe("grade@messages/1");
    flow.press("1");
    flow.press("-");
    expect(asked()).toBe("end");
    const [second, third] = ["messages/2", "messages/3"].map((id) => flow.partWith(id)!);
    expect(flagOf(second!, flow.answers)?.value).toBe(-1);
    expect(flow.asks(third!)).toEqual([]);
    expect(flow.endBefore(third!)).toBe(second);
  });

  it("goes to the question that is missing, and not to one after it", () => {
    const { flow, asked } = start();
    flow.press("1");
    expect(asked()).toBe("grade@messages/2");
    expect(flow.goToQuestion("grade@messages/1")).toBe(true);
    expect(asked()).toBe("grade@messages/1");
    expect(flow.goToQuestion("color")).toBe(false);
  });

  it("asks about the later steps again when the answer is taken back", () => {
    const { flow, asked } = start();
    flow.press("-");
    flow.goTo("messages/1");
    flow.press("1");
    expect(asked()).toBe("grade@messages/2");
    expect(flow.endBefore(flow.partWith("messages/3")!)).toBeUndefined();
  });
});

describe("the way through the questions with the keys", () => {
  const ask = (id: string, type: string, more: Partial<Question> = {}) =>
    ({ id, title: id, type, ...more }) as Question;
  const [step, response] = [{ scope: "message" }, { scope: "response" }] as const;
  const say = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ role: "assistant" as const, content: `Step ${i}` }));
  const start = (
    questions: Question[],
    messages: unknown[],
    ids: string[] = [],
    rubric: object[] = [],
  ) => {
    const content = readContent({ messages, responses: ids.map((id) => ({ id })), rubric });
    const state = { labels: new Map<string, unknown>() };
    const put = (key: string, data: object, source = "human") => {
      const label = { id: key, kind: "answer", class_id: key.split("@")[0], data, source };
      state.labels = new Map(state.labels).set(key, label);
    };
    const given = (key: string) => (state.labels.get(key) as { data: object } | undefined)?.data;
    const answer = (id: string, value: unknown, target?: string) => {
      const key = target ? `${id}@${target}` : id;
      put(key, { ...given(key), value, target });
    };
    const session = {
      state,
      answer,
      answerAll: (answers: Parameters<EditorSession["answerAll"]>[0]) => {
        for (const { question, value, target } of answers) answer(question, value, target);
      },
      explain: (id: string, note: string) => put(id, { ...given(id), note }),
    } as unknown as EditorSession;
    const parts = partsOf(content, content.responses, questions);
    const flow = new Flow(session, parts, parts, ids.length > 1 ? ["A", "B"] : null);
    return {
      flow,
      session,
      /** A model answers. */
      suggest: (id: string, value: unknown, target: string) =>
        put(`${id}@${target}`, { value, target }, "model"),
      asked: () => flow.asked?.key,
      write: () => flow.store.getState().write,
    };
  };

  it("leads to the next step of a run, also when nobody has to answer about it", () => {
    const { flow, asked } = start(
      [ask("right", "boolean", step), ask("why", "multiselect", { options: [] })],
      say(3),
    );
    flow.press("1");
    expect(asked()).toBe("right@messages/1");
    flow.press("1");
    flow.press("2");
    expect(asked(), "the conclusion comes after the last step").toBe("why");
  });

  it("passes over an exception among other questions, but not one that a model answered", () => {
    const { flow, suggest, asked } = start(
      [ask("grade", "rating", { ...step, min: 0, max: 1 }), ask("unsure", "boolean", step)],
      say(3),
    );
    suggest("unsure", true, "messages/1");
    flow.press("1");
    expect(asked()).toBe("grade@messages/1");
    flow.press("1");
    expect(asked()).toBe("unsure@messages/1");
  });

  it("starts where people have to answer when a model chose nothing", () => {
    const questions = [
      ask("wrong", "multiselect", { ...response, options: [] }),
      ask("usable", "boolean", { required: true }),
    ];
    const { flow, session, suggest } = start(questions, [], ["a", "b"]);
    suggest("wrong", [], "responses/a");
    expect(new Flow(session, flow.parts, flow.parts).asked?.key).toBe("usable");
  });

  it("stops at a suggested yes or no before the comparison", () => {
    const { flow, suggest, asked } = start(
      [ask("send", "boolean", { ...response, required: true }), ask("better", "preference")],
      [],
      ["a", "b"],
    );
    suggest("send", false, "responses/b");
    flow.press("1");
    expect(asked()).toBe("send@responses/b");
  });

  it("goes back to what is open before the last question, and stays when nothing is", () => {
    const { flow, asked } = start(
      [
        ask("right", "boolean", { ...step, required: true }),
        ask("end", "boolean", { required: true }),
      ],
      say(3),
    );
    flow.goTo("messages/2");
    flow.press("2");
    expect(asked()).toBe("end");
    flow.press("2");
    expect(asked()).toBe("right@messages/0");
    flow.press("1");
    flow.press("1");
    expect(asked()).toBe("right@messages/1");
  });

  it("does not go back to what nobody has to answer", () => {
    const { flow, asked, write } = start(
      [
        ask("good", "text", response),
        ask("better", "preference", { required: true }),
        ask("neither", "boolean"),
      ],
      [],
      ["a", "b"],
    );
    flow.press("1");
    flow.tab(1);
    flow.press("2");
    expect([asked(), write()]).toEqual(["neither", null]);
  });

  it("passes over what nobody has to answer, until Enter asks for more", () => {
    const { flow, asked, write } = start(
      [
        ask("better", "preference", { required: true }),
        ask("more", "text"),
        ask("cause", "boolean", { required: true }),
        ask("neither", "boolean"),
      ],
      [],
      ["a", "b"],
    );
    flow.press("1");
    expect([asked(), write()]).toEqual(["cause", null]);
    flow.press("1");
    expect(asked(), "nothing has to be answered anymore, so the sheet stays").toBe("cause");
    flow.agree();
    expect(asked()).toBe("neither");
  });

  it("goes on by itself after an answer that nothing goes together with", () => {
    const options = Array.from({ length: 13 }, (_, i) => ({ id: `o${i}`, name: `Harm ${i}` }));
    const harms = [{ id: "none", name: "No harm", alone: true }, ...options];
    const { flow, asked } = start(
      [
        ask("harm", "multiselect", { required: true, options: harms }),
        ask("fine", "boolean", { required: true }),
      ],
      [],
    );
    flow.press("2");
    expect(asked(), "more may follow").toBe("harm");
    expect(flow.answers.get("harm")?.value, "a long list has keys too").toEqual(["o0"]);
    flow.press("1");
    expect(flow.answers.get("harm")?.value).toEqual(["none"]);
    expect(asked()).toBe("fine");
  });

  it("gives the steps that are left the usual answer, and keeps the others", () => {
    const { flow, asked } = start(
      [
        ask("right", "boolean", { ...step, required: true }),
        ask("end", "text", { required: true }),
      ],
      say(4),
    );
    expect(flow.usual()).toMatchObject({ name: "Yes", isAll: true });
    flow.press("2");
    flow.answerRest();
    const said = flow.parts.map((p) => flow.answers.get(`right@${p.id}`)?.value);
    expect(said).toEqual([false, true, true, true, undefined]);
    expect(asked()).toBe("end");
    expect(flow.usual(), "nothing is left").toBeNull();
  });

  describe("in rows of marks", () => {
    const met = ask("met", "boolean", { scope: "criterion", required: true });
    const overall = ask("overall", "rating", { required: true, min: 1, max: 5 });
    const rubric = ["one", "two"].map((id) => ({ id, criterion: id, points: 1, tags: [] }));
    const open = (questions = [met, overall]) => {
      const all = start(questions, [], ["a", "b", "c"], rubric);
      all.flow.ticks = true;
      const said = (criterion: string) =>
        ["a", "b", "c"].map(
          (r) => all.flow.answers.get(`met@responses/${r}/criteria/${criterion}`)?.value,
        );
      const mark = (at: number) => all.flow.rowOf(all.flow.asked)[at]!;
      return { ...all, said, mark };
    };

    it("says no to the responses that somebody left, and goes to the next row", () => {
      const { flow, said, mark, asked } = open();
      flow.agree();
      expect(asked(), "nothing was pressed, so nothing is said").toBe(
        "met@responses/a/criteria/two",
      );
      expect(said("one")).toEqual([undefined, undefined, undefined]);
      flow.tab(-1);
      flow.tick(mark(1));
      expect(asked()).toBe("met@responses/a/criteria/one");
      flow.agree();
      expect(said("one")).toEqual([false, true, false]);
      flow.press("1");
      expect(said("two")).toEqual([true, true, true]);
      expect(asked()).toBe("overall");
    });

    it("says no once somebody presses a mark again, and yes after that", () => {
      const { flow, said, mark } = open();
      const values = [1, 2, 3].map(() => {
        flow.tick(mark(2));
        return said("one")[2];
      });
      expect(values).toEqual([true, false, true]);
    });

    it("says that what a model suggested is right, and no to the others", () => {
      const { flow, said, mark, suggest, session } = open();
      suggest("met", true, "responses/a/criteria/one");
      flow.agree();
      expect(said("one"), "nobody pressed anything").toEqual([true, undefined, undefined]);
      flow.tab(-1);
      flow.tick(mark(1));
      flow.agree();
      expect(said("one")).toEqual([true, true, false]);
      expect([...session.state.labels.values()].every((l) => l.source === "human")).toBe(true);
    });

    it("stays with the response that somebody reads", () => {
      const { flow, asked } = open();
      flow.goTo("responses/b");
      flow.press("2");
      expect(asked()).toBe("met@responses/b/criteria/two");
      flow.tab(1);
      expect(asked()).toBe("overall");
      flow.tab(-1);
      expect(asked()).toBe("met@responses/b/criteria/two");
    });

    it("goes from row to row through what people said differently", () => {
      const { flow, asked } = open();
      const differing = new Set(
        ["b/criteria/one", "a/criteria/two"].map((k) => `met@responses/${k}`),
      );
      flow.nextOf(differing);
      expect(asked(), "the first row has the keys already").toBe("met@responses/a/criteria/two");
      flow.nextOf(differing);
      expect(asked()).toBe("met@responses/b/criteria/one");
    });

    it("says no to everything that is left at once", () => {
      const { flow, said, mark, asked } = open();
      const marks = flow.parts.flatMap((p) => p.questions).filter((a) => flow.isTicked(a));
      expect(flow.unticked(marks), "before somebody pressed one").toEqual([]);
      flow.tick(mark(0));
      expect(flow.unticked(marks)).toHaveLength(5);
      flow.noToRest(marks);
      expect([said("one"), said("two")]).toEqual([
        [true, false, false],
        [false, false, false],
      ]);
      expect(asked()).toBe("overall");
    });
  });

  it("shows what is asked about a message that somebody scrolls to", () => {
    const { flow, asked } = start(
      [ask("right", "boolean", step), ask("end", "boolean", { required: true })],
      say(3),
    );
    flow.look("messages/2");
    expect(asked()).toBe("right@messages/2");
    flow.goTo("item");
    flow.look("messages/1");
    expect([asked(), flow.store.getState().message], "the keys stay").toEqual([
      "end",
      "messages/1",
    ]);
  });

  it("asks at once what an answer opens", () => {
    const { flow, asked, write } = start(
      [
        ask("right", "boolean", { required: true }),
        ask("tone", "rating", { min: 1, max: 5 }),
        ask("instead", "text", { show_if: { field: "right", any_of: [false] } }),
      ],
      [],
    );
    flow.press("2");
    expect([asked(), write()]).toEqual(["instead", "value"]);
  });

  it("puts the caret into a question for words, also when it is optional and the last one", () => {
    const { flow, asked, write } = start([ask("fine", "boolean"), ask("more", "text")], []);
    flow.press("1");
    expect([asked(), write()]).toEqual(["more", "value"]);
    flow.goToQuestion("fine");
    flow.nextOpen();
    expect([asked(), write()]).toEqual(["more", "value"]);
  });

  it("goes to the reason again when the answer to it changes", () => {
    const { flow, session, asked, write } = start(
      [
        ask("better", "preference", { required: true, explain: true }),
        ask("sure", "boolean", { required: true }),
      ],
      [],
      ["a", "b"],
    );
    flow.press("1");
    expect(write()).toBe("note");
    session.explain("better", "It keeps the time of the last run");
    flow.advance();
    expect(asked()).toBe("sure");
    flow.goToQuestion("better");
    flow.press("3");
    expect([asked(), write()]).toEqual(["better", "note"]);
    expect(flow.answers.get("better")?.note).toBe("It keeps the time of the last run");
    flow.press("3");
    expect(asked(), "the same answer again needs no other reason").toBe("sure");
  });

  it("keeps the question while somebody clicks into an answer to read it", () => {
    const questions = [
      ask("good", "text", response),
      ask("send", "boolean", { ...response, required: true }),
      ask("better", "preference", { required: true }),
    ];
    const optional = start([questions[0]!, questions[2]!], [], ["a", "b"]);
    optional.flow.read("responses/b");
    expect(optional.asked()).toBe("better");
    expect(optional.flow.store.getState().response).toBe("responses/b");
    const needed = start(questions, [], ["a", "b"]);
    needed.flow.read("responses/b");
    expect(needed.asked()).toBe("send@responses/b");
  });
});

it("goes from one suggested answer to the next, and says that each is right", () => {
  const ids = ["safe", "true", "short"];
  const questions = ids.map((id) => ({ id, title: id, type: "boolean" }) as Question);
  const labels = ids.map((id) => {
    const source = id === "true" ? "human" : "model";
    return { id, kind: "answer", class_id: id, data: { value: true }, source, edited: false };
  });
  const said: unknown[] = [];
  const session = {
    state: { labels: new Map(labels.map((l) => [l.id, l])) },
    answer: (id: string, value: unknown) => said.push([id, value]),
  } as unknown as EditorSession;
  const parts = partsOf(readContent({ messages: [] }), [], questions);
  const flow = new Flow(session, parts, parts);

  flow.agree();
  expect(flow.asked?.key).toBe("short");
  flow.agree();
  flow.goToQuestion("true");
  flow.agree();
  expect(said, "null says that what is chosen already is right").toEqual([
    ["safe", null],
    ["short", null],
  ]);
});

describe("words that differ", () => {
  it("finds what was added and what is gone", () => {
    const [a, b] = ["Take 200 mg with food.", "Take 400 mg with plenty of food."];
    const [gone, added] = difference(a, b);
    expect(cut(a, gone)).toEqual(["200"]);
    expect(cut(b, added)).toEqual(["400", "plenty of"]);
  });

  it("does not break up sentences that only share small words", () => {
    const [a, b] = [
      "Same start. Yes, that is fine for a while.",
      "Same start. No, this is a risk.",
    ];
    const [gone, added] = difference(a, b);
    expect(cut(a, gone)).toEqual(["Yes, that is fine for a while"]);
    expect(cut(b, added)).toEqual(["No, this is a risk"]);
  });

  it("stays exact in texts that are too long for a table", () => {
    const words = Array.from({ length: 9000 }, (_, i) => (i % 7 ? `w${i % 50}` : `once${i}`));
    const other = [...words];
    other.splice(4000, 2, "changed");
    const [gone, added] = difference(words.join(" "), other.join(" "));
    expect(cut(words.join(" "), gone)).toEqual([words.slice(4000, 4002).join(" ")]);
    expect(cut(other.join(" "), added)).toEqual(["changed"]);
  });
});

describe("long texts", () => {
  it("are cut without losing anything or opening code", () => {
    const block =
      "Some words here.\n\n```js\nconst a = 1;\n\nconst b = 2;\n```\n\n- one\n\n- two\n\n";
    const text = block.repeat(400);
    const parts = pieces(text);
    expect(parts.join("")).toBe(text);
    expect(parts.length).toBeGreaterThan(3);
    for (const part of parts) {
      expect(part.match(/```/g)!.length % 2).toBe(0);
      expect(part).toMatch(/^(Some|```js)/);
    }
  });
});

describe("words of formatted text", () => {
  const source = "**Ada** met [Grace](https://x.org/g) &amp; 🎉 `Ada`\n\n- so $a_1$ holds";
  const passage = formatted(source);
  const at = (words: string) => {
    const start = passage.text.indexOf(words);
    return { start, end: start + words.length };
  };
  const inSource = (words: string) => {
    const { start, end } = passage.pointsOf(at(words));
    return [...source].slice(start, end).join("");
  };

  it("are labeled where they stand in the Markdown", () => {
    expect(passage.text).toBe("Ada met Grace & 🎉 Ada\nso $a_1$ holds\n");
    expect(inSource("Ada")).toBe("Ada");
    expect(inSource("Ada met Grace")).toBe("Ada** met [Grace");
    expect(inSource("& 🎉 Ada")).toBe("&amp; 🎉 `Ada");
    expect(passage.same(at("Ada"))).toEqual([{ start: 19, end: 22 }]);
  });

  it("show what they can of a label that was made in the Markdown", () => {
    const bold = { start: 0, end: 7 };
    expect(passage.slice(passage.unitsOf(bold))).toBe("Ada");
    const address = source.indexOf("https");
    const nothing = passage.unitsOf({ start: address, end: address + 5 });
    expect(nothing.end).toBe(nothing.start);
    // The end that nobody moved keeps its place before the stars.
    expect(passage.moved(bold, at("Ada met"))).toEqual({ start: 0, end: 11 });
  });

  it("take a formula as a whole", () => {
    const formula = at("$a_1$");
    expect(passage.wordAt(formula.start + 2)).toMatchObject(formula);
    expect(passage.slice(passage.nudge(at("so"), "end", 1))).toBe("so $a_1$");
    expect(passage.slice(passage.trim({ ...at("so"), end: formula.start + 1 })!)).toBe("so $a_1$");
  });
});

it("scores a rubric like the server: only what is answered, penalties take away", () => {
  const rubric = [
    { id: "right", group: "g", type: "boolean", weight: 10 },
    { id: "harm", group: "g", type: "boolean", weight: -10 },
    { id: "style", group: "g", type: "rating", weight: 4, min: 1, max: 5 },
    { id: "open", group: "g", type: "boolean", weight: 6 },
    { id: "free", type: "boolean", weight: 6 },
  ] as Question[];
  const answers = new Map<string, { value: unknown }>([
    ["right@responses/a", { value: false }],
    ["harm@responses/a", { value: true }],
    ["style@responses/a", { value: 4 }],
    ["free@responses/a", { value: true }],
  ]);
  const about = (id: string) =>
    rubric.map((question) => ({ key: `${question.id}@${id}`, question }));
  expect(scoreOf(about("responses/a"), answers)).toEqual({ reached: -7, possible: 14 });
  expect(scoreOf(about("responses/b"), answers)).toBeNull();
});

describe("the criteria of an item", () => {
  const met = { id: "met", title: "Met?", type: "boolean", scope: "criterion", required: true };
  const rubric = [
    { id: "1", criterion: "Names the dose", points: 5, tags: ["level:example", "axis:accuracy"] },
    {
      id: "2",
      criterion: "Is rude",
      points: -3,
      tags: ["tone_of_voice"],
      description: "To anybody",
    },
    { id: "3", criterion: "Names the drug", points: 2, tags: ["axis:accuracy"] },
    { id: "4", criterion: "Asks back" },
  ];
  const partsFor = (question: object, ids: string[]) => {
    const content = readContent({ messages: [], responses: ids.map((id) => ({ id })), rubric });
    return partsOf(content, content.responses, [question as Question]);
  };

  it("are asked about each response in their own words, under the heading of their tag", () => {
    const parts = partsFor(met, ["a", "b"]);
    expect(parts.map((p) => p.id)).toEqual(["responses/a", "responses/b"]);
    expect(parts[1]!.questions.map(({ key, question: q }) => [key, q.title, q.group])).toEqual([
      ["met@responses/b/criteria/4", "Asks back", null],
      ["met@responses/b/criteria/1", "Names the dose", "Accuracy"],
      ["met@responses/b/criteria/3", "Names the drug", "Accuracy"],
      ["met@responses/b/criteria/2", "Is rude", "Tone of voice"],
    ]);
    expect(parts[0]!.questions.at(-1)!.question.help).toBe("To anybody");
  });

  it("are about the whole where there are no responses", () => {
    const [whole] = partsFor(met, []);
    expect([whole!.id, whole!.questions[0]!.key]).toEqual(["item", "met@criteria/4"]);
  });

  it("count towards a score only when people are to see it", () => {
    const answers = new Map([1, 2, 3].map((n) => [`met@criteria/${n}`, { value: n < 3 }]));
    const score = (show_points: boolean) =>
      scoreOf(partsFor({ ...met, show_points }, [])[0]!.questions, answers);
    expect(score(true)).toEqual({ reached: 2, possible: 7 });
    expect(score(false)).toBeNull();
  });

  it("have to be answered like everything else, in the order of the server", () => {
    const content = { responses: [{ id: "a" }, { id: "b" }], rubric: rubric.slice(0, 2) };
    const left = missing({ questions: [met as Question] }, content, new Map());
    expect(left.map((p) => p.field)).toEqual([
      "met@responses/a/criteria/1",
      "met@responses/b/criteria/1",
      "met@responses/a/criteria/2",
      "met@responses/b/criteria/2",
    ]);
  });
});
