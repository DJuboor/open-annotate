import { expect, test } from "vitest";
import { ratioOf, shapeOf } from "./shape";

const page = { width: 1200, room: 720, gap: 4, size: null, fewest: 3, hasTasks: true };
const phone = { ...page, width: 358, room: 600 };
const photos = { look: "photo", ratio: 16 / 9 } as const;

test("a few photos fill the page, and many are small", () => {
  const few = shapeOf({ ...page, ...photos, count: 3 });
  expect(few.columns).toBe(2);
  expect(2 * few.height!).toBeGreaterThan(page.room * 0.8);
  expect(shapeOf({ ...page, ...photos, ratio: 1, count: 5000 })).toMatchObject({ columns: 7 });
  expect(shapeOf({ ...phone, ...photos, ratio: 1, count: 5000 }).columns).toBe(3);
  expect(shapeOf({ ...phone, ...photos, count: 3 }).columns).toBe(1);
});

test("a size that somebody has chosen stays, however few photos there are", () => {
  expect(shapeOf({ ...page, ...photos, size: 148, count: 3 }).columns).toBe(7);
});

test("two clips beside each other stay whole on a phone", () => {
  const pairs = shapeOf({ ...phone, ...photos, ratio: 2.7, count: 14 });
  expect(pairs.columns).toBe(1);
  expect(pairs.picture).toBe(Math.round(358 / 2.7));
});

test("recordings are wide, and texts as high as their words need", () => {
  expect(shapeOf({ ...page, look: "sound", ratio: 1, count: 3 }).columns).toBe(1);
  expect(shapeOf({ ...page, look: "sound", ratio: 1, count: 60 }).columns).toBe(3);
  expect(shapeOf({ ...page, look: "text", ratio: 1, count: 900 })).toMatchObject({
    columns: 3,
    height: null,
  });
});

test("photos keep the shape that most of them have", () => {
  const photo = (width: number, height: number) => ({ modality: "image", width, height }) as const;
  expect(ratioOf([photo(1920, 1080), photo(1280, 720)])).toBeCloseTo(16 / 9);
  expect(ratioOf([photo(1920, 1080), photo(720, 1280), photo(500, 500)])).toBeCloseTo(4 / 3);
  expect(ratioOf([])).toBeCloseTo(4 / 3);
});
