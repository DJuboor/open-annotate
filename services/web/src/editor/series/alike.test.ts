import { expect, it } from "vitest";
import { findAlike } from "./alike";
import known from "./alike.fixture.json";

/** A signal with noise, and 40 beats in it of different height. Every tenth has another shape. */
function heart() {
  let seed = 7;
  const noise = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647 - 0.5;
  };
  const wave = Float32Array.from({ length: 40 * 300 }, noise);
  const [beats, others]: number[][] = [[], []];
  for (let n = 0; n < 40; n++) {
    const at = n * 300 + 150 + Math.round(noise() * 60);
    const isOther = n % 10 === 9;
    (isOther ? others : beats)!.push(at);
    for (let i = -60; i <= 60; i++) {
      const narrow = Math.exp(-((i / 5) ** 2)) - 0.4 * Math.exp(-(((i - 14) / 6) ** 2));
      const wide = Math.sin(i / 9) * Math.exp(-((i / 30) ** 2));
      wave[at + i]! += (isOther ? wide : narrow) * (6 + n / 10);
    }
  }
  return { wave, beats: beats!, others: others! };
}

it("finds every beat of the shape that was marked, exactly, and none of another shape", () => {
  const { wave, beats } = heart();
  const { at, likely } = findAlike({ channels: [wave], from: beats[0]!, to: beats[0]! });
  const found = [...at.slice(0, likely)].sort((a, b) => a - b);
  expect(found).toHaveLength(beats.length);
  found.forEach((place, i) => {
    expect(Math.abs(place - beats[i]!)).toBeLessThanOrEqual(1);
  });
});

it("is not misled by a channel on which there is only noise", () => {
  const { wave, beats } = heart();
  let seed = 11;
  const noise = wave.map(() => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  });
  const { likely } = findAlike({
    channels: [wave, noise],
    from: beats[0]! - 40,
    to: beats[0]! + 40,
  });
  expect(likely).toBe(beats.length);
});

it("finds the same as the search in all recordings, which the server does", () => {
  // tests/test_shapes.py holds finding/shapes.py to the same file.
  const channels = known.channels.map((c) => Float32Array.from(c, (v) => v ?? Number.NaN));
  for (const { from, to, likely, at, scores } of known.searches) {
    const found = findAlike({ channels, from, to });
    expect([...found.at]).toEqual(at);
    expect(found.likely).toBe(likely);
    scores.forEach((score, i) => {
      expect(found.scores[i]).toBeCloseTo(score, 3);
    });
  }
});
