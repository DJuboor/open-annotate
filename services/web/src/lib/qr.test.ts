import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { qr } from "./qr";

const rows = (text: string) => qr(text).map((row) => row.map((d) => (d ? "#" : ".")).join(""));

// Compared bit by bit with what the Python package "qrcode" makes of the same text and mask.
test("a code of version 1 is what another encoder makes", () => {
  expect(rows("Ada")).toEqual([
    "#######...###.#######",
    "#.....#...#.#.#.....#",
    "#.###.#.#.#.#.#.###.#",
    "#.###.#.##.##.#.###.#",
    "#.###.#.#.#.#.#.###.#",
    "#.....#.#..#..#.....#",
    "#######.#.#.#.#######",
    "........#.#..........",
    "#.#####..#.#..#####..",
    "#..#...#.######..##.#",
    "#..##.#..#..#.##..##.",
    "#..##..###.####..###.",
    ".######.###.#..#.....",
    "........###.#..#..#..",
    "#######...##.#..####.",
    "#.....#.#......##.###",
    "#.###.#.#..#.#..#.#..",
    "#.###.#.#######..#...",
    "#.###.#.#...#.##.....",
    "#.....#....####..#...",
    "#######.###.#..#..##.",
  ]);
});

test("longer texts, other alphabets and every kind of version are right too", () => {
  const secret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
  const uri = `otpauth://totp/OpenAnnotate:ada@lab.local?secret=${secret}&issuer=OpenAnnotate`;
  const known: [text: string, version: number, hash: string][] = [
    ["Grüße, 世界", 2, "f6398f91ae8aced7"],
    [uri, 6, "e2dc6270a226095c"],
    ["y".repeat(200), 10, "9d9550d437781823"],
    ["z".repeat(330), 13, "3d6af16d1371d091"],
    ["x".repeat(666), 20, "497df6c35a67d13f"],
  ];
  for (const [text, version, hash] of known) {
    const found = rows(text);
    expect(found.length).toBe(version * 4 + 17);
    const bits = found.join("\n").replaceAll("#", "1").replaceAll(".", "0");
    expect(createHash("sha256").update(bits).digest("hex").slice(0, 16)).toBe(hash);
  }
  expect(() => qr("x".repeat(667))).toThrow("too long");
});
