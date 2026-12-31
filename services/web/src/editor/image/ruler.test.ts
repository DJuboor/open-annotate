import { expect, test, vi } from "vitest";
import type { Point, Shape } from "../canvas/geometry";
import { Ruler } from "./ruler";

vi.stubGlobal(
  "Path2D",
  class {
    moveTo() {}
    lineTo() {}
    closePath() {}
  },
);
const shape = (kind: string, data: object) => ({ id: "1", kind, data }) as unknown as Shape;
const box = (x: number, y: number, w: number, h: number): Point[] => [
  [x, y],
  [x + w, y],
  [x + w, y + h],
  [x, y + h],
];

test("a mosaic is measured in meters, as GeographicLib does", () => {
  // Pixels of 10 cm in UTM 32N at 600000 E, 5300000 N. The numbers to compare with are pyproj's.
  const degrees = [
    [10.3365909749, 47.8455612525],
    [10.3633150468, 47.8452469701],
    [10.3363599057, 47.8365662659],
    [10.3630793611, 47.836252082],
  ];
  const ruler = new Ruler({ degrees, microns: null }, 20_000, 10_000);
  expect(ruler.where([4000, 3000])).toBe("47.842800° N, 10.341866° E");
  const roof = shape("polygon", { rings: [box(4000, 3000, 1230, 700)] });
  expect(ruler.size(roof)).toBe("123 × 70 m"); // 123.034 and 70.019
  expect(ruler.area(roof)).toBe("8,610 m²"); // 8614.75
  const road = shape("polyline", { points: [[1000, 1000], [9000, 7000], [15000, 2000]] }); // biome-ignore format: a line
  expect(ruler.size(road)).toBe("1.78 km"); // 1781.515
  expect(ruler.area(road)).toBeNull();
});

test("a slide is measured in micrometers, without the holes", () => {
  const ruler = new Ruler({ degrees: null, microns: [0.5, 0.25] }, 80_000, 60_000);
  expect(ruler.where([40_000, 20_000])).toBe("20.000, 5.000 mm");
  const gland = shape("polygon", { rings: [box(0, 0, 400, 400), box(100, 100, 200, 200)] });
  expect(ruler.size(gland)).toBe("200 × 100 µm");
  expect(ruler.area(gland)).toBe("15,000 µm²");
});
