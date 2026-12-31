import { expect, test } from "vitest";
import { bitsOf, listBits } from "@/map/bits";
import { fromLink, toLink } from "./link";

const MAP = "01a2b5d4-4ce1-7096-ad8a-2d631fd195cc";

test("some hundred points of a large map fit into an address and come back", () => {
  const points = Array.from({ length: 400 }, (_, i) => i * 2499 + (i % 7));
  const link = toLink(MAP, bitsOf(1_000_000, points))!;
  expect(link.length).toBeLessThan(1500);
  expect(new URLSearchParams({ chosen: link }).toString()).toBe(`chosen=${link}`);
  const { mapId, chosen } = fromLink(link, 1_000_000);
  expect(mapId).toBe(MAP);
  expect([...listBits(chosen!)]).toEqual(points);
});

test("nothing and too much are not written, and nonsense chooses nothing", () => {
  expect(toLink(MAP, bitsOf(9))).toBeNull();
  expect(toLink(MAP, new Uint8Array(1000).fill(255))).toBeNull();
  const link = toLink(MAP, bitsOf(9, [8]))!;
  expect(fromLink(link, 8).chosen).toBeNull();
  for (const text of ["", MAP, `${MAP}.%%`]) expect(fromLink(text, 9).chosen).toBeNull();
});
