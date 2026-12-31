import { expect, it, vi } from "vitest";
import { filesIn, pack } from "@/pages/projects/import/pack";
import { sort } from "@/pages/projects/import/send";
import { areExported, labelsAmong } from "./labels";
import { areFew } from "./pixels";

/** Four times 100 numbers: of a mask when the file says "mask", else of a photo. */
vi.mock("./pixels", async (original) => ({
  ...(await original<object>()),
  pixelsOf: async (file: Blob) => {
    const isMask = (await file.text()) === "mask";
    return Uint8ClampedArray.from({ length: 400 }, (_, i) => (isMask ? 255 : (i * 37) % 251));
  },
}));

const file = (path: string, text = "x") => ({ path, file: new File([text], path) });
const photos = (...paths: string[]) => paths.map((path) => file(path));
const masks = (...paths: string[]) => paths.map((path) => file(path, "mask"));
const zip = async (path: string, ...files: ReturnType<typeof file>[]) => ({
  path,
  file: new File([await pack(files)], path),
});
const pathsOf = (files: { path: string }[]) => files.map((f) => f.path);

it.each([
  ["a folder beside", photos("set/images/a.jpg", "set/images/b.jpg"), masks("set/masks/a.png")],
  ["the same folder", photos("set/a.jpg", "set/b.jpg"), masks("set/a_mask.png")],
  ["one with a word before", photos("train/a.jpg"), masks("train_masks/a_mask.gif")],
  [
    "Cityscapes",
    photos("leftImg8bit/val/x/x_1_leftImg8bit.png"),
    masks("gtFine/val/x/x_1_gtFine_color.png", "gtFine/val/x/x_1_gtFine_labelIds.png"),
  ],
  [
    "a folder for each photo",
    photos("s/e1/images/e1.png", "s/f2/images/f2.png"),
    masks("s/e1/masks/9a.png", "s/e1/masks/9b.png", "s/f2/masks/9c.png"),
  ],
  [
    "our own export",
    photos("e/images/x/photos/1.jpg", "e/images/x/photos/2.jpg"),
    masks("e/semantic/x/photos/1.png", "e/instance/x/photos/1.png"),
  ],
  ["folders that say nothing", photos("x/1.png", "x/2.png"), masks("y/1.png", "y/2.png")],
])("masks in %s are labels", async (_, pictures, labels) => {
  const list = file("classes.txt", "background\ncat");
  expect(pathsOf(await labelsAmong([...pictures, ...labels, list])).sort()).toEqual(
    pathsOf([...labels, list]).sort(),
  );
});

it("two folders of photos with the same names stay photos", async () => {
  const none = async (...files: ReturnType<typeof file>[]) =>
    expect(await labelsAmong(files)).toEqual([]);
  await none(...photos("left/1.png", "left/2.png", "right/1.png", "right/2.png"));
  await none(...photos("images/1.png", "masks/1.png")); // photos, whatever the folder is called
  await none(...masks("before/1.png", "after/1.png")); // pages in black and white
  await none(...photos("a/1.jpg", "a/2.jpg"), ...masks("masks/1.png", "masks/3.png"));
  const frames = masks("Annotations/bear/00000.png", "Annotations/bear/00001.png");
  await none(...photos("JPEGImages/bear/00000.jpg", "JPEGImages/bear/00001.jpg"), ...frames);
});

it("knows the few colors of a mask, and white on black with soft edges", () => {
  const gray = (values: number[]) => Uint8ClampedArray.from(values.flatMap((v) => [v, v, v, 255]));
  const many = Array.from({ length: 500 }, (_, i) => i % 200);
  expect(areFew(gray(many.map((v) => v % 20)))).toBe(true);
  expect(areFew(gray(many))).toBe(false);
  expect(areFew(gray([...many, ...Array(4000).fill(0), ...Array(900).fill(255)]))).toBe(true);
});

it("sends masks with the labels, and says which pictures are none", async () => {
  const pictures = photos("set/images/a.jpg", "set/images/b.jpg");
  const labels = masks("set/masks/a.png");
  const inside = async (blob: Blob) => [...(await filesIn(blob))!.keys()];

  const loose = await sort([...pictures, ...labels]);
  expect(pathsOf(loose.media)).toEqual(pathsOf(pictures));
  expect(loose.labels?.title).toBe("set");
  const packed = (await filesIn(loose.labels!.blob))!;
  expect([...packed.keys()]).toEqual(["set/masks/a.png", "pictures-not-masks.txt"]);
  const list = await (await packed.get("pictures-not-masks.txt")!()).text();
  expect(list).toBe("set/images/a.jpg\nset/images/b.jpg");

  const together = await zip("set.zip", ...pictures, ...labels);
  expect(await areExported([together])).toBe(true);
  const whole = await sort([together]);
  expect(await inside(whole.labels!.blob)).toEqual(pathsOf([...pictures, ...labels]));
  expect([...whole.packed.keys()]).toEqual(pathsOf(pictures));

  const apart = [await zip("photos.zip", ...pictures), await zip("masks.zip", ...labels)];
  expect(await areExported(apart)).toBe(true);
  const both = await sort(apart);
  expect(both.labels?.name).toBe("masks.zip");
  expect(await inside(both.labels!.blob)).toContain("pictures-not-masks.txt");
  expect(both.archives.map((a) => a.names)).toEqual([pathsOf(pictures)]);
});

it("takes masks without their pictures only where people said that these are labels", async () => {
  const [one] = masks("a_mask.png");
  expect((await sort([one!])).labels).toBeNull();
  expect((await sort([one!], { areLabels: true })).labels).toMatchObject({ name: "a_mask.png" });
  expect((await sort(photos("a.jpg"), { areLabels: true })).labels).toBeNull();
});
