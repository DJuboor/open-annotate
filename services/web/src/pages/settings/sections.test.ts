import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endOf } from "./keys/life";
import {
  keysState,
  modelsState,
  openTo,
  signInState,
  storageState,
  webhooksState,
} from "./sections";
import { addressOf } from "./webhooks/words";

vi.mock("@/shell/me", () => ({}));

beforeEach(() => void vi.useFakeTimers({ now: new Date("2026-03-04T12:00:00Z") }));
afterEach(() => void vi.useRealTimers());

it("shows only what the role may open, without empty groups", () => {
  const open = openTo(["member", "keys.manage", "audit.read"]);
  expect(open.map((g) => [g.name, g.sections.map((s) => s.id)])).toEqual([
    ["Access", ["api-keys"]],
    ["Record", ["audit"]],
  ]);
  expect(openTo(["member"])).toEqual([]);
});

describe("the state of a section", () => {
  it("names the ways to sign in that are on", () => {
    const okta = { name: "Okta", enabled: true };
    expect(signInState([{ ...okta, enabled: false }]).text).toBe("With a password");
    expect(signInState([okta, { name: "Google", enabled: true }]).text).toBe(
      "Okta and Google, or a password",
    );
    const both = { sso_required: true, two_step_required: true };
    expect(signInState([okta], both).text).toBe("Only Okta");
    expect(signInState([], { ...both, sso_required: false }).text).toBe(
      "With a password and a code",
    );
  });

  it("warns before a key expires and after", () => {
    const [never, soon, over] = [null, "2026-03-10T12:00:00Z", "2026-03-01T12:00:00Z"].map(
      (expires_at) => ({ expires_at }),
    );
    expect(keysState([])).toEqual({ text: "None yet", short: "" });
    expect(keysState([never!]).tone).toBeUndefined();
    expect(keysState([never!, soon!])).toMatchObject({
      text: "2 keys, 1 expires soon",
      tone: "warn",
    });
    expect(keysState([soon!, over!])).toMatchObject({ text: "2 keys, 1 expired", tone: "bad" });
    expect(endOf(soon!)).toBe("Expires in 6 days");
    expect(endOf(never!)).toBe("Never expires");
  });

  it("says which connection does not work", () => {
    const model = {
      name: "Jev",
      problem: null,
      included: false,
      downloading: null,
      capabilities: [],
    };
    expect(modelsState([model]).text).toBe("1 model");
    expect(
      modelsState([model, { ...model, name: "vLLM", problem: "Nothing answers" }]),
    ).toMatchObject({
      text: "vLLM does not answer",
      tone: "bad",
    });
    const own = { ...model, problem: "Nothing answers", included: true };
    expect(modelsState([own]).tone, "its first start is no fault").toBeUndefined();
    const bucket = { name: "Photos", problem: null };
    expect(storageState([bucket]).tone).toBeUndefined();
    expect(storageState([bucket, { name: "Old", problem: "The key is wrong" }])).toMatchObject({
      text: "Old does not work",
      tone: "bad",
    });
    const hook = { enabled: true, last_delivery_at: "2026-03-04T11:00:00Z", last_status: 204 };
    expect(webhooksState([hook]).tone).toBeUndefined();
    expect(webhooksState([hook, { ...hook, last_status: null }]).text).toBe(
      "2 addresses, 1 does not answer",
    );
    // What is off fails nobody.
    expect(webhooksState([{ ...hook, enabled: false, last_status: 500 }]).tone).toBeUndefined();
  });
});

it("tells the host of an address from the rest", () => {
  expect(addressOf("https://example.com/hooks/a?b=1")).toEqual({
    host: "example.com",
    path: "/hooks/a?b=1",
  });
  expect(addressOf("https://example.com/")).toEqual({ host: "example.com", path: "" });
});
