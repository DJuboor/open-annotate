import { expect, test } from "vitest";
import { sort } from "./send";

const dropped = (...paths: string[]) =>
  sort(paths.map((path) => ({ path, file: new File(["id,label\n1.jpg,1\n"], path) })));

test.each([
  [["aerial-cactus/train.csv", "aerial-cactus/train/1.jpg"], "aerial cactus"],
  [["cat_boxes.csv", "photos/1.jpg"], "cat boxes"],
])(
  "a project is called like the folder with the labels, else like their file",
  async (paths, title) => {
    expect((await dropped(...paths)).labels?.title).toBe(title);
  },
);

test("without a file with labels, the folders that files are in are looked at", async () => {
  const photos = ["flowers/rose/1.jpg", "flowers/tulip/2.jpg"];
  const { labels, media } = await dropped(...photos, "flowers/LICENSE.txt");
  expect(labels).toMatchObject({ name: "files.txt", title: "flowers" });
  expect(await labels!.blob.text()).toBe(photos.join("\n"));
  expect(media.map((f) => f.path)).toEqual(photos);
  expect((await dropped("rose/1.jpg", "tulip/2.jpg")).labels?.title).toBe("rose, tulip");
  expect((await dropped("1.jpg", "2.jpg")).labels).toBeNull();
});
