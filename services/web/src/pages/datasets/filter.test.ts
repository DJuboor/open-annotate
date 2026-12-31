import { expect, test } from "vitest";
import { type Address, change, readFilter } from "./filter";

const addressOf = (text: string): Address => {
  const params = new URLSearchParams(text);
  return { one: (n) => params.get(n), many: (n) => params.getAll(n) };
};

test("an address without conditions is an empty filter", () => {
  expect(readFilter(addressOf("item=1&sort=-brightness&q=&is=broken&range=[1]"))).toEqual({});
});

test("conditions on fields keep their types, and can be changed one by one", () => {
  const field = 'the "odd" = field';
  const written = change(field, ["7", 7, true])([]);
  const params = new URLSearchParams(written.map((v) => ["is", v]));
  params.append("range", '["speed",80,null]');
  const address = addressOf(params.toString());
  expect(readFilter(address)).toEqual({
    metadata: { [field]: ["7", 7, true] },
    numbers: { speed: [80, null] },
  });
  expect(change("site", ["A"])(address.many("is"))).toHaveLength(2);
  expect(change("speed", null)(address.many("range"))).toEqual([]);
});

test("projects and days", () => {
  const id = "01a2b262-c538-71cf-bfb7-aed69f10ab29";
  expect(readFilter(addressOf(`project=${id}`))).toEqual({ in_project: id });
  expect(readFilter(addressOf(`project=not:${id}`))).toEqual({ not_in_project: id });
  expect(readFilter(addressOf("project=none"))).toEqual({ used: false });
  const now = Date.parse("2026-12-26T12:00:00Z");
  expect(readFilter(addressOf("added=7d"), now)).toEqual({
    added_after: "2026-12-19T12:00:00.000Z",
  });
  const days = readFilter(addressOf("added=2026-01-31..2026-01-31"));
  expect(Date.parse(days.added_before!) - Date.parse(days.added_after!)).toBe(86_400_000);
  expect(readFilter(addressOf("added=x..y"))).toEqual({});
});
