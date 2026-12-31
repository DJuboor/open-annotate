import { expect, test } from "vitest";
import { addressesIn } from "./addresses";

test("addresses are found in anything people paste, once each", () => {
  const pasted = `Ada Lovelace <Ada@Lab.org>; "Hopper, Grace" <grace@lab.org>,
    mailto:alan@lab.co.uk\tAlan\nada@lab.org. (joan@lab.local) o'neil@lab.org`;
  expect(addressesIn(pasted)).toEqual({
    found: ["ada@lab.org", "grace@lab.org", "alan@lab.co.uk", "joan@lab.local", "o'neil@lab.org"],
    unclear: [],
  });
});

test("what looks like an address but is none is named", () => {
  expect(addressesIn("ada@lab, x@@y.org, just words, @grace, b@c..d")).toEqual({
    found: [],
    unclear: ["ada@lab", "x@@y.org", "@grace", "b@c..d"],
  });
});

test("a forgotten @ is named, and names and titles are not", () => {
  expect(addressesIn("carl.acme.com, Dr. J.R. Ewing, St. John, ada@lab.org")).toEqual({
    found: ["ada@lab.org"],
    unclear: ["carl.acme.com"],
  });
});
