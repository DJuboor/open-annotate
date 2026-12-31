import { afterEach, expect, test, vi } from "vitest";
import { http } from "@/api/client";
import type { FoundFile } from "@/ui";
import { endUpload, hereBefore, startUpload, timeLeft, useUploads, whatNext } from "./uploads";

test("only a refused file fails; a lost connection never does", () => {
  expect(whatNext(204, 1)).toBe("done");
  expect(whatNext(0, 99)).toBe("wait");
  expect(whatNext(403, 1)).toBe("new link");
  expect(whatNext(403, 2)).toBe("give up");
  expect(whatNext(503, 4)).toBe("later");
  expect(whatNext(503, 5)).toBe("give up");
  expect(whatNext(413, 1)).toBe("give up");
});

/** Given what the server counted, one line says it, and nothing when every file is new. */
test("an upload says how many of its files were here already", () => {
  expect(hereBefore({ copies: 0, alike: 0 }, 30)).toBeNull();
  expect(hereBefore({ copies: 0, alike: null }, 30)).toBeNull();
  expect(hereBefore({ copies: 28, alike: 0 }, 30)).toBe("28 of them were here already.");
  expect(hereBefore({ copies: 28, alike: 1 }, 30)).toMatch(/^28 .* already, and 1 more looks /);
  expect(hereBefore({ copies: 28, alike: null }, 30)).toMatch(/only files that are exactly the/);
  expect(hereBefore({ copies: 1, alike: 0 }, 1)).toBe("It was here already.");
});

test("the time left follows the speed of the last seconds", () => {
  const samples: [number, number][] = [
    [0, 100],
    [2000, 300],
    [4000, 500],
  ];
  expect(timeLeft(samples, 1500)).toBe(10_000);
  expect(timeLeft(samples.slice(0, 1), 1500)).toBeNull();
});

test("the parts of a scan are never more than all of an upload", () => {
  const file = new File(["x"], "IM0001");
  startUpload({ id: "d", name: "D" }, [{ path: "ct/IM0001", file, isScan: true }], []);
  const { id, bytes, files } = useUploads.getState().uploads.at(-1)!;
  // In a TAR: a header, the file up to 512 bytes, and the end of 1024.
  expect({ bytes, files }).toEqual({ bytes: 2048, files: 1 });
  endUpload(id);
});

/** Gives this answer to every file that is sent. */
function answer(status: number, body?: object) {
  class Answered extends XMLHttpRequest {
    override status = status;
    override responseText = body ? JSON.stringify(body) : "";
    override getResponseHeader = () => (status ? "application/json" : null);
    override send() {
      setTimeout(() => this.dispatchEvent(new Event("loadend")));
    }
  }
  vi.stubGlobal("XMLHttpRequest", Answered);
}

/** Starts to send one file, which gets this answer. */
function send(status: number, body?: object, tables: FoundFile[] = []) {
  answer(status, body);
  const target = { url: "/files/own/a.jpg", headers: {}, uri: "upload://a.jpg" };
  vi.spyOn(http, "POST").mockResolvedValue({ data: [target] } as never);
  const files = [{ path: "a.jpg", file: new File(["x"], "a.jpg") }];
  startUpload({ id: "d", name: "D" }, files, [], tables);
  return () => useUploads.getState().uploads.at(-1)!;
}
afterEach(() => {
  for (const { id } of useUploads.getState().uploads) endUpload(id);
  vi.unstubAllGlobals();
});

test("a bucket that refuses this page is not taken for a lost connection", async () => {
  const server = vi.spyOn(http, "GET").mockResolvedValue({} as never);
  const refused = send(0);
  await vi.waitFor(() => expect(refused().state).toBe("waiting"));
  expect(refused().problem).toMatch(/cannot send files/);
  endUpload(refused().id);

  server.mockRejectedValue(new Error("no connection"));
  const lost = send(0);
  await vi.waitFor(() => expect(lost().state).toBe("waiting"));
  expect(lost().problem).toBeNull();
});

test("a file that the server refuses is listed with what the server says", async () => {
  const upload = send(413, { message: "Files may be at most 500 MB" });
  await vi.waitFor(() => expect(upload().state).toBe("finished"));
  expect(upload().failed).toEqual([{ path: "a.jpg", error: "Files may be at most 500 MB" }]);
});

/** Given a photo and a table about it, the table is read once the photo is an item. */
test("what a table says about the files comes in after them", async () => {
  const asked: object[] = [];
  const job = { state: "succeeded", result: { updated: 1, notes: ["1 row is about more"] } };
  vi.spyOn(http, "GET").mockResolvedValue({ data: job } as never);
  const about = { path: "x/about.csv", file: new File(["y"], "about.csv") };
  const upload = send(204, undefined, [about]);
  vi.mocked(http.POST).mockImplementation((async (path: string, { body }: { body: object }) => {
    if (path.endsWith("uploads"))
      return { data: [{ url: "/about.csv", headers: {}, uri: "upload://about.csv" }] };
    asked.push(body);
    const isAdded = path.endsWith("items");
    return { data: isAdded ? { created: 1, updated: 0, errors: [] } : { id: "job" } };
  }) as never);
  await vi.waitFor(() => expect(upload().reading).toBe("about.csv"));
  await vi.waitFor(() => expect(upload().state).toBe("finished"), 3000);
  expect(asked).toEqual([
    { items: [expect.objectContaining({ key: "a.jpg", uri: "upload://a.jpg" })] },
    { source: "file", uri: "upload://about.csv", rows_are: "descriptions" },
  ]);
  expect(upload()).toMatchObject({ files: 1, added: 1, failed: [] });
  expect(upload().notes).toEqual([
    "about.csv: it describes 1 item",
    "about.csv: 1 row is about more",
  ]);
});

/** Given two archives and a table, each archive is opened, and the table read after both. */
test("archives that come together become items one after the other", async () => {
  const asked: { uri?: string }[] = [];
  const results = [
    { state: "succeeded", result: { created: 3, skipped: { exe: 1 }, notes: [], errors: [] } },
    { state: "failed", error: "This ZIP file is damaged" },
    { state: "succeeded", result: { updated: 3 } },
  ];
  vi.spyOn(http, "GET").mockImplementation((async () => ({ data: results.shift() })) as never);
  const archive = (path: string) => ({ path, file: new File(["y"], path), holds: 4 });
  const table = { path: "about.csv", file: new File(["y"], "about.csv") };
  interface Body {
    files: { name: string }[];
    uri?: string;
  }
  vi.spyOn(http, "POST").mockImplementation((async (path: string, { body }: { body: Body }) => {
    if (path.endsWith("uploads"))
      return { data: body.files.map(({ name }) => ({ url: "/", headers: {}, uri: name })) };
    asked.push(body);
    return { data: { id: "job" } };
  }) as never);
  answer(204);
  startUpload({ id: "d", name: "Harbor" }, [archive("a.zip"), archive("b.zip")], ["May"], [table]);
  const upload = () => useUploads.getState().uploads.at(-1)!;
  await vi.waitFor(() => expect(upload().state).toBe("finished"), 5000);
  expect(asked).toEqual([
    { source: "file", uri: "a.zip", tags: ["May"] },
    { source: "file", uri: "b.zip", tags: ["May"] },
    { source: "file", uri: "about.csv", rows_are: "descriptions" },
  ]);
  expect(upload()).toMatchObject({ files: 8, added: 3 });
  expect(upload().failed).toEqual([{ path: "b.zip", error: "This ZIP file is damaged" }]);
  expect(upload().notes).toEqual([
    "a.zip: files of these kinds are left out: .exe",
    "about.csv: it describes 3 items",
  ]);
});

test("an upload waits while the server cannot reach its own files", async () => {
  const upload = send(503, { code: "storage_unavailable", message: "The key is wrong" });
  await vi.waitFor(() => expect(upload().state).toBe("waiting"));
  expect(upload()).toMatchObject({ problem: "The key is wrong", failed: [] });
});
