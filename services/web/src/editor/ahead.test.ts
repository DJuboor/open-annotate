import { expect, it, vi } from "vitest";
import { prepare, prepared } from "./ahead";

it("hands out what was prepared once, to who opens that file", () => {
  const drop = vi.fn();
  prepare("scan", "/a", () => "a", drop);
  expect(prepared("scan", "/b")).toBeUndefined();
  expect(prepared("scan", "/a")).toBe("a");
  expect(prepared("scan", "/a")).toBeUndefined();
  expect(drop).not.toHaveBeenCalled();
});

it("keeps one file of a kind, and starts it once", () => {
  const start = vi.fn(() => "a");
  const drop = vi.fn();
  prepare("video", "/a", start, drop);
  prepare("video", "/a", start, drop);
  expect(start).toHaveBeenCalledOnce();
  prepare("video", "/b", () => "b", drop);
  expect(drop).toHaveBeenCalledExactlyOnceWith("a");
  expect(prepared("video", "/b")).toBe("b");
});
