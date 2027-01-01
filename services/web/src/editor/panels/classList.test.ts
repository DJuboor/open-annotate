import { describe, expect, it } from "vitest";
import type { ObjectClass } from "../types";
import { digitsOf, inTree, rowsOf } from "./classList";
import { type Kept, keep } from "./kept";

const make = (id: string, more: Partial<ObjectClass> = {}): ObjectClass => ({
  id,
  name: id,
  color: "#2563EB",
  kinds: ["bbox"],
  ...more,
});
const heading = (id: string, more: Partial<ObjectClass> = {}) => make(id, { kinds: [], ...more });

const show = (
  classes: ObjectClass[],
  state: {
    used?: Record<string, number>;
    active?: string;
    opened?: string;
    absent?: string[];
    likely?: string[];
    kept?: Kept;
  } = {},
) =>
  rowsOf(
    inTree(classes),
    new Map(Object.entries(state.used ?? {})),
    state.active ?? null,
    state.opened ?? null,
    new Set(state.absent),
    state.likely,
    state.kept,
  ).map((r) =>
    [r.group ? (r.group.open ? "v" : ">") : (r.digit ?? "-"), r.isNext && "+", r.item.id]
      .filter(Boolean)
      .join(" "),
  );

const animals = [
  heading("animals"),
  ...["cat", "dog", "cow"].map((id) => make(id, { parent: "animals" })),
];
const things = [
  heading("things"),
  ...Array.from({ length: 12 }, (_, i) => make(`thing${i + 1}`, { parent: "things" })),
];

describe("the list of classes", () => {
  it("gives digits to the first ten classes and none to a heading", () => {
    expect(show(animals)).toEqual(["v animals", "1 cat", "2 dog", "3 cow"]);
  });

  it("keeps the digits of stages and events as they stand, whatever is used", () => {
    const stage = (id: string) => make(id, { kinds: ["segment"], part_ms: 30_000 });
    const event = (id: string) => make(id, { kinds: ["segment"] });
    const night = [
      ...["wake", "n1", "n2", "n3", "rem"].map(stage),
      ...["arousal", "apnea", "hypopnea", "leg", "snore", "cough"].map(event),
    ];
    const rows = show(night, { used: { cough: 9, rem: 3 }, active: "cough" });
    expect(rows[0]).toBe("1 wake");
    expect(rows.slice(4, 6)).toEqual(["5 rem", "6 arousal"]);
    expect(rows.slice(-2)).toEqual(["0 snore", "- cough"]);
  });

  it("folds groups when there are more classes than digits, and opens the one in use", () => {
    expect(show([...animals, ...things], { active: "dog" })).toEqual([
      "v animals",
      "1 cat",
      "2 dog",
      "3 cow",
      "> things",
    ]);
    const other = show([...animals, ...things], { active: "dog", opened: "things" });
    expect(other.slice(0, 4)).toEqual(["> animals", "v things", "1 thing1", "2 thing2"]);
    expect(other.slice(-2)).toEqual(["- thing11", "- thing12"]);
  });

  it("knows the digits of a group before it is open", () => {
    const tree = inTree([make("person"), ...animals, ...things]);
    const digits = digitsOf(tree);
    for (const active of ["cat", "thing4"]) {
      const shown = rowsOf(tree, new Map(), active, null).filter((r) => r.digit);
      for (const { item, digit } of shown)
        expect([item.id, digits.get(item.id)]).toEqual([item.id, digit]);
    }
    expect([digits.get("person"), digits.get("thing1"), digits.get("animals")]).toEqual([
      "1",
      "2",
      undefined,
    ]);
  });

  it("counts what is below a heading, and says which keys open it", () => {
    const rows = rowsOf(
      inTree([...animals, ...things]),
      new Map([
        ["cat", 2],
        ["cow", 1],
      ]),
      "thing1",
      null,
    );
    expect(rows[0]).toMatchObject({ count: 3, group: { open: false, keys: "shift+1" } });
  });

  it("offers one more of a numbered group, after those in use", () => {
    const speakers = [
      heading("speakers", { interchangeable: true }),
      ...[1, 2, 3, 4].map((n) => make(`speaker${n}`, { parent: "speakers" })),
      make("noise"),
    ];
    expect(show(speakers, { active: "speaker1" })).toEqual(["v speakers", "1 speaker1", "5 noise"]);
    expect(show(speakers, { active: "speaker1", used: { speaker1: 4 } })).toEqual([
      "v speakers",
      "1 speaker1",
      "2 + speaker2",
      "5 noise",
    ]);
  });

  it("keeps the digits of speakers, however many there are", () => {
    const all = [
      heading("speakers", { interchangeable: true }),
      ...Array.from({ length: 20 }, (_, i) => make(`s${i + 1}`, { parent: "speakers" })),
      make("other"),
      make("noise"),
    ];
    const used = { s1: 1, s2: 2, s9: 1 };
    expect(show(all, { active: "s1", used })).toEqual([
      "v speakers",
      "1 s1",
      "2 s2",
      "3 + s3",
      "- s9",
      "9 other",
      "0 noise",
    ]);
    expect(digitsOf(inTree(all)).get("noise")).toBe("0");
  });

  it("gives the digits to the classes that somebody used in the project, and moves none", () => {
    const many = Array.from({ length: 40 }, (_, i) => make(`c${i}`));
    let kept: Kept = [];
    const use = (...ids: string[]) => {
      for (const id of ids) {
        const rows = rowsOf(inTree(many), new Map(), null, null, new Set(), [], kept);
        kept = keep(
          kept,
          id,
          rows.slice(0, 10).map((r) => r.item.id),
        );
      }
      return show(many, { kept });
    };
    expect(use().slice(0, 11).at(-1)).toBe("- c10"); // the first ten of the schema have them
    expect(use("c2", "c30", "c20").slice(0, 4)).toEqual(["1 c30", "2 c20", "3 c2", "4 c3"]);
    expect(use("c20", "c2").slice(0, 3)).toEqual(["1 c30", "2 c20", "3 c2"]);
    // With every digit in use, only what is used far more often takes one, from the rarest.
    const all = use("c11", "c12", "c13", "c14", "c15", "c16", "c17", ...Array(11).fill("c18"));
    expect(all.slice(0, 4)).toEqual(["1 c30", "2 c20", "3 c2", "4 c11"]);
    expect(use("c18").slice(0, 4)).toEqual(["1 c18", "2 c20", "3 c2", "4 c11"]);
  });

  it("shows classes that are used or absent here before the others, without a digit", () => {
    expect(show(animals, { absent: ["cat"] })).toEqual(["v animals", "1 cat", "2 dog", "3 cow"]);
    const many = Array.from({ length: 40 }, (_, i) => make(`c${i}`));
    const state = { used: { c30: 1, c17: 0 }, absent: ["c17"] };
    expect(show(many, state).slice(9, 13)).toEqual(["0 c9", "- c30", "- c17", "- c10"]);
  });

  it("puts likely classes first among more than a hundred, and only they have digits", () => {
    const names = Array.from({ length: 120 }, (_, i) => `c${i}`);
    const kept = [["c5", 1, 1]] as const;
    expect(
      show(
        names.map((id) => make(id)),
        { likely: ["c90", "c80", "c5"], kept },
      ).slice(0, 5),
    ).toEqual(["1 c90", "2 c5", "- c80", "- c0", "- c1"]);
    const many = [heading("all"), ...names.map((id) => make(id, { parent: "all" }))];
    const likely = ["c90", "c80", "c70"];
    expect(show(many, { likely })).toEqual(["1 c90", "2 c80", "3 c70", "> all"]);
    // What is used takes the place of the last that is not, so that no digit changes its class.
    expect(show(many, { likely, used: { c70: 1 } }).slice(0, 3)).toEqual([
      "1 c90",
      "2 c80",
      "3 c70",
    ]);
    const used = { c70: 1, c5: 2 };
    expect(show(many, { likely, used, absent: ["c90"] }).slice(0, 4)).toEqual([
      "- c90",
      "2 c5",
      "3 c70",
      "> all",
    ]);
  });
});
