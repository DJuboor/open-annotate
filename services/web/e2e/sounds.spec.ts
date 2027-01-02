/** Calls of animals, which are boxes in time and frequency. */
import type { Schemas } from "../src/api/client";
import { drag, expect, expectClose, type Point, stored, take, test } from "./world";

const RATE = 256_000;

/** One second with a tone of 40 kHz from 200 to 300 ms. */
function bat(): Buffer {
  const head = Buffer.from("RIFF0000WAVEfmt 00000000000000000000data0000");
  const samples = Int16Array.from({ length: RATE }, (_, i) =>
    i >= 0.2 * RATE && i < 0.3 * RATE ? 9000 * Math.sin((2 * Math.PI * 40_000 * i) / RATE) : 0,
  );
  head.writeUInt32LE(36 + samples.byteLength, 4);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); // as it is, not compressed
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.writeUInt32LE(samples.byteLength, 40);
  return Buffer.concat([head, Buffer.from(samples.buffer)]);
}

test("the call of a bat is a box with the times and frequencies where it was drawn", async ({
  world,
}) => {
  const { api, page } = world.owner;
  const { id: dataset } = await api.call<{ id: string }>("POST", `/orgs/${world.orgId}/datasets`, {
    name: "Bats",
  });
  const data = bat();
  const [target] = await api.call<Schemas["UploadTarget"][]>(
    "POST",
    `/datasets/${dataset}/uploads`,
    { files: [{ name: "bat.wav", size: data.length }] },
  );
  const { url, headers, uri } = target!;
  await page.request.put(url, { data, headers });
  await api.call("POST", `/datasets/${dataset}/items`, { items: [{ key: "bat.wav", uri }] });
  const templates = await api.call<Schemas["SchemaTemplate"][]>("GET", "/schema-templates");
  const project = await api.call<Schemas["ProjectDetail"]>(
    "POST",
    `/orgs/${world.orgId}/projects`,
    {
      name: "Bats",
      modality: "audio",
      dataset_id: dataset,
      label_schema: templates.find((t) => t.id === "animal-calls")!.label_schema,
    },
  );
  await expect.poll(async () => (await world.open(project)).length).toBe(1);
  const [task] = await world.open(project);
  await take(page, task!);

  // The server says how high it goes, so the page chooses what suits bats, and plays slowly.
  await expect(page.getByRole("button", { name: "Speed 0.1×" })).toBeVisible();
  const sound = (await page.getByRole("application", { name: /^Waveform/ }).boundingBox())!;
  const edge = page.getByRole("separator", { name: "Height of the spectrogram" });
  const tall = Number(await edge.getAttribute("aria-valuenow"));
  const [side, above] = [64, 68]; // pixels: the frequencies beside it, times and waveform above it
  const at = (ms: number, kHz: number): Point => [
    sound.x + side + (ms / 1000) * (sound.width - side),
    sound.y + above + tall * (1 - (kHz - 10) / 110),
  ];
  await page.keyboard.press("2");
  await drag(page, at(190, 46), at(310, 34));
  const only = async () => {
    const [label, ...others] = await stored(world.owner, task!);
    expect(others).toEqual([]);
    expect(label!.class_id).toBe("bat");
    return label!.data as Schemas["Segment"];
  };
  const drawn = await only();
  expectClose(drawn, { start_ms: 190, end_ms: 310 }, 3);
  expectClose(drawn, { low_hz: 34_000, high_hz: 46_000 }, 600);

  // By a corner, by a key and by typing.
  await drag(page, at(310, 46), at(400, 60));
  await page.keyboard.press("Shift+y");
  await page.getByRole("button", { name: "Times and frequencies" }).click();
  await page.getByLabel("Starts, s").fill("0.2004");
  await page.getByLabel("Starts, s").press("Enter");
  const moved = await only();
  expectClose(moved, { start_ms: 200.4, end_ms: 400 }, 3);
  expect(moved.start_ms).toBe(200.4);
  expectClose(moved, { high_hz: 60_000 }, 900);
  expect(moved.low_hz!).toBeLessThan(drawn.low_hz!);
});
