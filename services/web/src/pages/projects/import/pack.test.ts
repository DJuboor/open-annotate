import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { addTo, filesIn, pack } from "./pack";

const file = (path: string, text: string) => ({ path, file: new File([text], path) });
const folder = mkdtempSync(join(tmpdir(), "pack-"));
afterAll(() => rmSync(folder, { recursive: true }));

/** What another program finds in an archive. It checks the sums as well. */
async function read(archive: Blob): Promise<Record<string, string>> {
  const path = join(folder, "a.zip");
  writeFileSync(path, new Uint8Array(await archive.arrayBuffer()));
  const code =
    "import json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps({n:z.read(n).decode() for n in z.namelist()}))";
  return JSON.parse(execFileSync("python3", ["-c", code, path], { encoding: "utf8" }));
}

describe("archives", () => {
  it("can be opened by other programs, also after files were added", async () => {
    const first = await pack([
      file("labels/a.txt", "0 0.5 0.5 1 1"),
      file("Straße/empty.json", ""),
    ]);
    const both = await addTo(first, [file("config.xml", "<View>ü</View>")]);
    expect(await read(both!)).toEqual({
      "labels/a.txt": "0 0.5 0.5 1 1",
      "Straße/empty.json": "",
      "config.xml": "<View>ü</View>",
    });
    const inside = await filesIn(both!);
    expect([...inside!.keys()]).toEqual(["labels/a.txt", "Straße/empty.json", "config.xml"]);
    expect(await (await inside!.get("config.xml")!()).text()).toBe("<View>ü</View>");
  });
  it("of other programs are unpacked", async () => {
    const path = join(folder, "b.zip");
    const code =
      "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED); z.writestr('a/b.txt','cat '*500)";
    execFileSync("python3", ["-c", code, path]);
    const inside = await filesIn(new Blob([readFileSync(path)]));
    expect(await (await inside!.get("a/b.txt")!()).text()).toBe("cat ".repeat(500));
  });
  it("show the beginning of a file without unpacking all of it", async () => {
    const path = join(folder, "c.zip");
    const code =
      "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED); z.writestr('a.txt',' '.join(map(str,range(400000)))); z.writestr('b.txt','0 1')";
    execFileSync("python3", ["-c", code, path]);
    const inside = await filesIn(new Blob([readFileSync(path)]));
    const start = await (await inside!.get("a.txt")!(4096)).text();
    expect(start.startsWith("0 1 2 3 ")).toBe(true);
    expect(start.length).toBeGreaterThan(2048);
    expect(start.length).toBeLessThan(200_000);
    expect(await (await inside!.get("b.txt")!(4096)).text()).toBe("0 1");
  });
  it("are told from other files", async () => {
    expect(await filesIn(new Blob(['{"images": []}']))).toBeNull();
    expect(await addTo(new Blob(["{}"]), [file("a", "b")])).toBeNull();
  });
});
