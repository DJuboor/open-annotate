import { expect, it, vi } from "vitest";
import { http } from "./client";
import { put } from "./storage";

it("names the rule that a bucket lacks, and a connection only when it is lost", async () => {
  class Refused extends XMLHttpRequest {
    override send() {
      setTimeout(() => this.dispatchEvent(new Event("error")));
    }
  }
  vi.stubGlobal("XMLHttpRequest", Refused);
  const server = vi.spyOn(http, "GET").mockResolvedValue({} as never);
  const send = () => put({ url: "https://bucket.example/a.csv", headers: {} }, new Blob(["a"]));
  await expect(send()).rejects.toThrow(/CORS/);
  server.mockRejectedValue(new Error("no connection"));
  await expect(send()).rejects.toThrow(/Check your connection/);
  vi.unstubAllGlobals();
});
