import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { Combined } from "./Combined";

const answer = { combined: {} as object };
const idle = { mutate: vi.fn(), isPending: false };
vi.mock("@/shell/project", () => ({
  useCanInProject: () => true,
  useProject: () => ({
    id: "p",
    modality: "image",
    label_schema: {
      classes: [{ id: "car" }],
      questions: [
        { id: "land", type: "select" },
        { id: "note", type: "text" },
      ],
    },
  }),
}));
vi.mock("@/api/client", () => ({
  refresh: vi.fn(),
  api: { useQuery: () => ({ data: answer.combined }), useMutation: () => idle },
}));
vi.mock("@/shell/Jobs", () => ({
  useJob: () => undefined,
  isRunning: () => false,
  JobProgress: () => null,
}));

const LEVEL = { sure: 0.95, answers: 212, changed: 200, settled: 140, examples: ["t"] };
const FOUND = {
  computed_at: "2027-01-01T00:00:00Z",
  refreshing: false,
  answers: 4310,
  tasks: 4500,
  waiting: 190,
  levels: [LEVEL],
  examples: [
    {
      task: { id: "t", item_key: "a.webp", modality: "image" },
      answers: [
        {
          question_id: "land",
          title: "Land?",
          target: null,
          text: "River",
          sure: 0.9996,
          now: "Forest",
          said: [
            { user: { id: "1", name: "Lena Fischer" }, text: "River", agrees: true },
            { user: { id: "2", name: "Chloé Marchand" }, text: "Forest", agrees: false },
          ],
        },
      ],
    },
  ],
  people: [],
  used: null,
  job: null,
};

function show(more: object) {
  answer.combined = { ...FOUND, ...more };
  return render(<Combined />, { wrapper: MemoryRouter }).container;
}

it("says what would change, with everybody's answers side by side, and what stays", () => {
  const text = show({}).textContent;
  expect(text).toContain(
    "It would change 212 of 4,310 final answers, and settle 140 of the 190 tasks that wait for a review.",
  );
  expect(text).toContain("River99% sure, final now: Forest");
  expect(text).toContain("ChloéForest");
  expect(text).toContain("What people mark and written answers are not combined");
});

it("says what was done, and offers to take it back", () => {
  const nothing = { ...LEVEL, answers: 0, changed: 0, settled: 0, examples: [] };
  const used = { changed: 200, settled: 140, at: "2027-01-01T00:00:00Z", user: { name: "Boss" } };
  const page = show({ levels: [nothing], used });
  expect(page.textContent).toContain(
    "Everybody's answers changed 200 finished tasks and settled 140 tasks that waited for a review. Used by Boss",
  );
  const [use, undo] = [...page.querySelectorAll("button")].filter((b) =>
    /final|Undo/.test(b.textContent ?? ""),
  );
  expect(use?.disabled).toBe(true);
  expect(undo?.textContent).toBe("Undo");
});

it("is not there where nobody answered what somebody else did", () => {
  expect(show({ tasks: 0 }).textContent).toBe("");
});
