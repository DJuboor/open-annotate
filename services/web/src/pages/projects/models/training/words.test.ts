import { describe, expect, it } from "vitest";
import { about, growth, inShares, inWords, ofTen, outlook, type Trained } from "./words";

describe("saying how good a model is", () => {
  it("says all and nothing only when that is so", () => {
    expect([0, 0.004, 0.83, 0.996, 1].map(ofTen)).toEqual([
      "0 of 10",
      "1 of 10",
      "8 of 10",
      "9 of 10",
      "all",
    ]);
  });

  it("says what it finds and how often that is right", () => {
    expect(inWords({ found: 0.8, right: 0.9 })).toBe(
      "it finds 8 of 10 objects, and 9 of 10 it finds are right.",
    );
    expect(inWords({ found: 0, right: null })).toBe("it finds nothing.");
  });

  it("gives estimates of time in round numbers", () => {
    expect([20, 61, 700, 7000].map(about)).toEqual([
      "less than a minute",
      "about 1 minute",
      "about 12 minutes",
      "about 2 hours",
    ]);
  });

  it("says whether more labels were worth it", () => {
    const made = (pictures: number, ap50: number) =>
      ({ pictures, score: { ap50, objects: 5000 } }) as Trained;
    expect(outlook([made(100, 0.3), made(300, 0.5)])).toContain("labeling more is worth it");
    expect(outlook([made(300, 0.5), made(400, 0.505)])).toContain("hardly made it better");
    expect(outlook([made(300, 0.5), made(400, 0.4)])).toContain("got worse");
  });

  it("calls two models about equal when so few objects cannot tell them apart", () => {
    const said = (objects: number, by: number) => {
      const made = (ap50: number) => ({ pictures: 9, score: { ap50, objects } }) as Trained;
      return outlook([made(0.5), made(0.5 + by)]);
    };
    expect(said(26, 0.19)).toContain("about as good, as far as 26 objects can show");
    expect(said(26, -0.19)).toContain("about as good");
    expect(said(26, 0.2)).toContain("made it better");
    expect(said(100, -0.11)).toContain("got worse");
    expect(said(1000, 0.04)).toContain("made it better");
  });

  it("says of an earlier model how much it finds and how often that is right", () => {
    const made = (found: number, right: number | null) => ({ score: { found, right } }) as Trained;
    expect(inShares(made(0.65, 0.94))).toBe("finds 65%, 94% right");
    expect(inShares(made(0, null))).toBe("finds 0%");
  });

  it("compares numbers of pictures, not two trainings on the same ones", () => {
    const made = (name: string, pictures: number) =>
      ({ name, pictures, comparable: true, score: { ap50: 0.5 } }) as Trained;
    const models = [made("third", 300), made("stopped early", 300), made("first", 100)];
    expect(growth({ models }).map((m) => m.name)).toEqual(["first", "third"]);
  });
});
