/** What the site shows as an export is what the server writes. The fixture comes from its writers. */
import { expect, test } from "vitest";
import type { Label, Workspace } from "@/editor/types";
import type { KindId } from "../kinds";
import { exported } from "./exports";
import fixture from "./exports.fixture.json";

const rowsOf = (kind: keyof typeof fixture) => {
  const { workspace, labels } = fixture[kind] as unknown as {
    workspace: Workspace;
    labels: Label[];
  };
  return exported(kind as KindId, workspace, labels).map((row) => row.text);
};
const written = (kind: keyof typeof fixture) => fixture[kind].rows as unknown;

test("COCO annotations have the numbers of the server", () => {
  const server = written("outline") as object[];
  expect(rowsOf("outline").map((row) => JSON.parse(row))).toEqual(
    server.map((row) => expect.objectContaining(row)),
  );
});

test("a preference and a rubric have the fields of the server", () => {
  for (const kind of ["compare", "rubric"] as const) {
    const [server] = written(kind) as object[];
    expect(server).toMatchObject(JSON.parse(rowsOf(kind)[0]!));
  }
});

test("names count characters as Python does, also after an emoji", () => {
  const [server] = written("text") as { entities: object[]; relations: object[] }[];
  const rows = rowsOf("text").map((row) => JSON.parse(row));
  const inOrder = rows.slice(0, 2).toSorted((a, b) => a.start - b.start);
  expect(inOrder).toMatchObject(server!.entities);
  expect(rows[2]).toEqual(server!.relations[0]);
});

test("tracks, captions, cuboids and events are written character by character", () => {
  expect(`${rowsOf("video").join("\n")}\n`).toBe(written("video"));
  expect(`WEBVTT\n\n${rowsOf("voice").join("\n\n")}\n`).toBe(written("voice"));
  expect(`${rowsOf("cloud").join("\n")}\n`).toBe(written("cloud"));
  const [, ...events] = (written("beat") as string).trimEnd().split("\n");
  expect(rowsOf("beat")).toEqual(events);
});

test("the voxels of an organ have the number that dataset.json gives its class", () => {
  const { labels } = JSON.parse(written("organ") as string);
  const shown = JSON.parse(`{${rowsOf("organ").join(", ")}}`);
  expect(Object.keys(shown)).toHaveLength(2);
  expect(labels).toMatchObject(shown);
});
