import { expect, test } from "vitest";
import { pack } from "@/pages/projects/import/pack";
import type { FoundFile } from "@/ui";
import { areAnswered, partTables } from "./tables";

const file = (path: string, text = "x"): FoundFile => ({ path, file: new File([text], path) });
const photos = ["mai/IMG_1.jpg", "mai/IMG_2.jpg", "7.jpg"].map((path) => file(path));

/** An Excel file, which keeps the texts of its cells in a list. */
async function book(...texts: string[]): Promise<FoundFile> {
  const strings = `<sst>${texts.map((t) => `<si><t>${t}</t></si>`).join("")}</sst>`;
  const inside = [file("xl/workbook.xml"), file("xl/sharedStrings.xml", strings)];
  return { path: "book.xlsx", file: new File([await pack(inside)], "book.xlsx") };
}

test.each([
  ["with folders and an ending", "photo,site\nmai/IMG_1.jpg,Lyon\n"],
  ["as Windows writes them", 'photo;site\n"C:\\Bilder\\IMG_1.jpg";Lyon\n'],
  ["without an ending", "site\tid\nLyon\tIMG_2\n"],
  ["in lines of JSON", '{"file_name": "IMG_1.jpg", "site": "Lyon"}\n'],
  ["where nothing names the columns", "IMG_1.jpg,Lyon\n"],
])("a table that names files %s is about them", async (_, text) => {
  const { about, answers, others } = await partTables([file("photos.csv", text)], photos);
  expect([about.length, answers.length, others.length]).toEqual([1, 0, 0]);
});

/** Given numbers, a list of texts and files that this page cannot look into. */
test("rows about something else stay items, and the server looks into what is unclear", async () => {
  const some = [
    file("prices.csv", "city,price\nLyon,7\nOslo,12\nRome,9\n"),
    file("reviews.csv", "text\nA quiet room\n"),
    await book("Photo", "IMG_1.jpg", "Lyon"),
    await book("City", "Lyon"),
    file("about.parquet", "PAR1"),
  ];
  const { about, others } = await partTables(some, photos);
  expect(others.map((f) => f.path)).toEqual(["prices.csv", "reviews.csv"]);
  expect(about).toHaveLength(3);
});

test.each([
  ["a class", "image_id,label\nIMG_1,cat\n"],
  ["the word for a class in a longer name", 'imageName,"Bird species"\nIMG_1.jpg,Merle\n'],
  ["a column for each class", "id,healthy,rust,scab\nIMG_1,1,0,0\nIMG_2,0,0,1\n"],
  ["shares of a model", "id,healthy,rust\nIMG_1,0.93,0.07\n"],
  ["yes or no about one thing", "id,has_cactus\nIMG_1,1\nIMG_2,0\n"],
  ["answers of a crowd", "HITId,Input.image,Answer.mood\nx1,IMG_1.jpg,good\nx2,IMG_2.jpg,bad\n"],
  ["captions", "image,caption\nIMG_1.jpg,A dog runs\nIMG_1.jpg,The dog is wet\n"],
  ["a file and its number", "IMG_1.jpg 0\nIMG_2.jpg 0\n".replaceAll(" ", "\t")],
])("a table with %s has an answer for each file", async (_, text) => {
  expect(await areAnswered([...photos, file("train.csv", text)])).toBe(true);
});

test("a description is no answer, and neither is a class of something else", async () => {
  const described = file("photos.csv", "file,photographer,width,height\nIMG_1.jpg,Kim,640,480\n");
  expect(await areAnswered([...photos, described])).toBe(false);
  expect(await areAnswered([...photos, file("other.csv", "id,label\nx9,cat\n")])).toBe(false);
  expect(await areAnswered(photos)).toBe(false);
});

test("the files can be in an archive beside their table, or in the same one", async () => {
  const table = file("train.csv", "image_id,label\nIMG_1,cat\n");
  const archive = { path: "images.zip", file: new File([await pack(photos)], "images.zip") };
  expect(await areAnswered([archive, table])).toBe(true);
});
