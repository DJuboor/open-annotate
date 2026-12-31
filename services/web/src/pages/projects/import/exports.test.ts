import { expect, test } from "vitest";
import { exportsAmong, filesOf } from "./exports";
import { pack } from "./pack";

const file = (path: string, text = "x") => ({ path, file: new File([text], path) });
const project = (path: string, at: string, controls: string[], image = "") => {
  const result = controls.map((from_name) => ({ from_name }));
  const task = {
    id: 1,
    annotations: [{ completed_by: 4, result }],
    updated_at: at,
    data: { image },
  };
  return file(path, JSON.stringify([task, task]));
};
const setup = (name: string, controls: string[]) =>
  file(name, `<View>${controls.map((c) => `<Choices name="${c}" toName="i"/>`)}</View>`);

test("exports that were dropped together are told apart, each with what belongs to it", async () => {
  const photos = project(
    "project-3.json",
    "2026-12-18T09:00:00Z",
    ["label", "quality"],
    "/data/a.jpg",
  );
  const later = project(
    "later/project-3.json",
    "2026-12-25T09:00:00Z",
    ["label", "quality"],
    "/data/a.jpg",
  );
  const texts = project("project-5.json", "2026-12-17T09:00:00Z", ["label", "mood"]);
  const task = file("annotations.xml", "<annotations> <version>1.1</version>");
  const archive = file("cvat.zip");
  archive.file = new File([await pack([task, file("images/a.jpg")])], "cvat.zip");
  const config = setup("setup of project 3.xml", ["label", "quality", "remark"]);
  const picture = file("media/a.jpg");
  const all = [photos, later, texts, archive, config, picture];

  const found = await exportsAmong(all);
  expect(found.map((e) => [e.file, e.items, e.at?.slice(0, 10)])).toEqual([
    [later, 2, "2026-12-25"],
    [photos, 2, "2026-12-18"],
    [texts, 2, "2026-12-17"],
    [archive, 1, undefined],
  ]);
  expect(await filesOf(found[0]!, found, all)).toEqual([later, config, picture]);
  expect(await filesOf(found[2]!, found, all)).toEqual([texts]);
  expect(await filesOf(found[3]!, found, all)).toEqual([archive]);
});

test("one export with whatever is beside it needs no question", async () => {
  const photos = project("project-3.json", "2026-12-18T09:00:00Z", ["label"]);
  const pictures = file("photos.zip");
  pictures.file = new File([await pack([file("a.jpg"), file("notes.txt")])], "photos.zip");
  expect(await exportsAmong([photos, pictures, file("a.jpg"), file("list.json", "[]")])).toEqual(
    [],
  );
});
