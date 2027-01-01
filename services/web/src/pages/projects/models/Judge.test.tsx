import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { LeftOut, Requests } from "./Asked";
import { Judge, type Judged, standsIn } from "./Judge";
import type { FirstPass } from "./words";

const project = {
  id: "p",
  modality: "chat",
  workflow: { labels_per_item: 3 },
  label_schema: { questions: [{ id: "q", title: "Q", type: "preference" }] },
};
vi.mock("@/shell/project", () => ({ useProject: () => project }));

const share = (share: number, items = 200) => ({
  ...{ share, items },
  ...{ low: share - 0.055, high: share + 0.055 },
});
const QUESTION: Judged = {
  ...{ class_id: "q", name: "Does it help?", people: share(0.75), model: share(0.7) },
  ...{ several: 200, testable: 5, tested: 5, as_good: 4, orders: null },
  ...{ random: 200, pool: "open", more: 683 },
  rates: [{ value: true, name: "Yes", says: 0.7, corrected: 0.6, low: 0.54, high: 0.66 }],
};
const show = (q: Partial<Judged>) =>
  render(
    <MemoryRouter>
      <Judge found={{ judged: { questions: [{ ...QUESTION, ...q }] } } as FirstPass} />
    </MemoryRouter>,
  );

/** Given a question with yes or no, the share is said and corrected, with what would halve it. */
it("says what a share becomes", () => {
  show({});
  screen.getByText(/It says yes to 70%\. Corrected by the 200 items chosen at random/);
  screen.getByText(/: 60%, between 54 and 66%\. About 690 more would halve this range\./);
  screen.getByText("People with each other");
  screen.getByText("It agrees with the others as well as 4 of your 5 people do.");
});

/** Given too little, the sentence of the test says what is missing instead. */
it("says what the test lacks", () => {
  expect(standsIn({ ...QUESTION, tested: 0, several: 12 }).text).toContain("50 items that several");
  expect(standsIn({ ...QUESTION, tested: 0, testable: 2 }).text).toContain("three people who each");
  expect(standsIn({ ...QUESTION, as_good: 2 }).tone).toBe("bad");
});

/** Given a judge that likes the first response, that is said before anybody has answered. */
it("says how often the order decides", () => {
  show({ orders: share(0.61), model: null, people: null, rates: [], random: 0 });
  screen.getByText("Same in both orders");
  screen.getByText(/In 39 of 100 its answer changed/);
  expect(screen.queryByText(/Measured on what people answered/)).toBeNull();
});

/** Given chats with pictures and videos, a model that sees takes the pictures and no model the others. */
it("says before a run what is left out, and how often it asks", () => {
  const model = { requests_per_item: 2, sees_pictures: false } as Parameters<
    typeof LeftOut
  >[0]["model"];
  const media = { pictures: 12, others: 3 };
  const { rerender } = render(<LeftOut model={model} media={media} />);
  screen.getByText("15 chats are left to people");
  screen.getByText(/12 with pictures, which this model cannot see, and 3 with videos/);
  rerender(<LeftOut model={{ ...model, sees_pictures: true }} media={media} />);
  screen.getByText("3 chats are left to people");
  rerender(<Requests model={model} />);
  screen.getByText("Each item is sent twice, because responses are compared in both orders.");
  Object.assign(project.label_schema.questions[0]!, { type: "boolean", scope: "criterion" });
  rerender(<Requests model={{ ...model, requests_per_item: 11.4 }} />);
  screen.getByText("Each item is sent 11.4 times, because each criterion is asked by itself.");
});
