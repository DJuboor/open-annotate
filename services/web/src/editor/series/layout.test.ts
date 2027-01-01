import { expect, it } from "vitest";
import type { Channel } from "./copy";
import { changed, type Look, lanesOf, UNTOUCHED, withHidden } from "./layout";

const named = (names: string[]) =>
  names.map(
    (name): Channel => ({
      name,
      unit: null,
      clock: 0,
      offset: 0,
      low: 0,
      high: 1,
      typical: [0, 1],
    }),
  );
const channels = named(["time_x", "back_x", "back_y", "back_z", "ecg", "resp"]);
const names = (look: Look) =>
  lanesOf(channels, look).map((l) => l.channels.map((i) => channels[i]!.name).join("+"));

it("lays x, y and z of one sensor over each other, and nothing else", () => {
  expect(names(UNTOUCHED)).toEqual(["time_x", "back_x+back_y+back_z", "ecg", "resp"]);
});

it("lays what a joint was told to do over what it did", () => {
  const robot = named(["gripper", "gripper commanded", "pan", "lift commanded"]);
  const lanes = lanesOf(robot, UNTOUCHED).map((l) => l.channels);
  expect(lanes).toEqual([[0, 1], [2], [3]]);
});

it("moves, joins, parts and hides lanes, and brings hidden ones back to their place", () => {
  let look = changed(channels, UNTOUCHED, 2, { do: "move", by: -1 });
  expect(names(look)).toEqual(["time_x", "ecg", "back_x+back_y+back_z", "resp"]);
  look = changed(channels, look, 3, { do: "join" });
  look = changed(channels, look, 1, { do: "hide" });
  expect(names(look)).toEqual(["time_x", "back_x+back_y+back_z+resp"]);
  look = changed(channels, look, 1, { do: "part" });
  look = changed(channels, look, 0, { do: "size", by: 1 });
  expect(names(look)).toEqual(["time_x", "back_x", "back_y", "back_z", "resp"]);
  look = withHidden(look, ["ecg"], false);
  expect(names(look)).toEqual(["time_x", "ecg", "back_x", "back_y", "back_z", "resp"]);
  expect(lanesOf(channels, look)[0]!.size).toBe(1.6);
});
