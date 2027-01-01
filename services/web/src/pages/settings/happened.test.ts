import { expect, test } from "vitest";
import { ACTIONS, type AuditEvent, sentence } from "./happened";

const names = {
  role: (key: string) => ({ reviewer: "Reviewer", annotator: "Annotator" })[key] ?? key,
  person: (email: string) => (email === "lena@example.com" ? "Lena" : email),
  personById: (id: string) => (id === "1" ? "Lena" : "Somebody"),
};

const say = (action: string, detail: AuditEvent["detail"], target_name: string | null = null) =>
  sentence({ action, detail, target_name } as AuditEvent, names)
    .map((p) => (typeof p === "string" ? p : `*${p.name}*`))
    .join("");

test("events read as sentences", () => {
  expect(
    say("member.role_changed", { member: "lena@example.com", was: "annotator", now: "reviewer" }),
  ).toBe("gave *Lena* the role *Reviewer*, before it was Annotator");
  const many = ["a", "b", "c", "d"].map((name) => `${name}@example.com`);
  expect(say("member.team_changed", { emails: many, team: "Manila" })).toBe(
    "put *4 people* into the team *Manila*",
  );
  expect(say("member.team_changed", { emails: ["lena@example.com"], team: null })).toBe(
    "took *Lena* out of their team",
  );
  expect(say("project.member_set", { emails: many }, "Signs")).toBe("added *4 people* to *Signs*");
  const left = { name: "Ann", returned_tasks: 50, given_tasks: 150, given_to: "1" };
  expect(say("member.removed", left)).toContain(
    ", whose 150 open tasks went to *Lena* and 50 back to the queue",
  );
  expect(say("project.deleted", { name: "Signs" })).toBe("deleted the project *Signs*");
  expect(say("project.updated", { changed: { name: ["A", "B"] } }, "B")).toBe(
    "renamed the project *A* to *B*",
  );
  expect(say("project.updated", { changed: { instructions: true, workflow: {} } }, "B")).toBe(
    "changed the instructions and how work is done of the project *B*",
  );
  expect(say("project.updated", { changed: { archived: false } }, "B")).toBe(
    "took the project *B* out of the archive",
  );
  expect(say("dataset.updated", { name: "Cars", changed: ["description", "name"] })).toBe(
    "changed the description and the name of the dataset *Cars*",
  );
  expect(
    say("tasks.edited", { matched: 1200, edit: { action: "assign", user_ids: ["1"] } }, "Signs"),
  ).toBe("gave at most 1,200 tasks in *Signs* to *Lena*");
  expect(
    say("tasks.edited", { matched: 12, changed: 1, edit: { action: "send_to_review" } }, "Signs"),
  ).toBe("sent 1 task in *Signs* to review");
  expect(
    say("role.changed", {
      was: { name: "L", permissions: ["a"] },
      now: { name: "L", permissions: ["b", "c"] },
    }),
  ).toBe("changed the role *L*: 2 rights more, 1 right less");
  const file = { name: "COCO", project: "Animals", tasks: 1200 };
  expect(say("export.created", { ...file, tasks: null })).toBe(
    "exported labels of *Animals* as *COCO*",
  );
  expect(say("export.downloaded", file)).toBe(
    "downloaded the export *COCO* of *Animals* with 1,200 tasks",
  );
  expect(say("agreement.downloaded", {}, "Signs")).toBe(
    "downloaded the agreement between people in *Signs*",
  );
  const period = { since: "2026-12-01", until: "2026-12-07" };
  expect(say("report.downloaded", { ...period, user_id: "1", project: "Animals" })).toMatch(
    /^downloaded the report about \*Lena\* in \*Animals\*, Dec 1.* to Dec 7/,
  );
  const key = { name: "ci", was: "viewer", now: "reviewer", added_to: ["A", "B"] };
  expect(say("api_key.changed", key)).toBe(
    "changed the API key *ci* to the role *Reviewer*, before it was viewer. It was added to A and B",
  );
  expect(say("account.signed_in", { how: "authenticator" })).toBe(
    "signed in with a password and an authenticator",
  );
  expect(say("sso.sign_in_failed", { reason: "email_not_allowed" }, "Okta")).toBe(
    "could not sign in through *Okta*, because the address is outside the allowed domains",
  );
  expect(say("account.forgotten", { returned_tasks: 1 })).toBe(
    "was forgotten on the command line of the server. 1 open task went back to the queue",
  );
  expect(say("something.new_here", {}, "X")).toBe("something new here: *X*");
});

test("no kind of event breaks without details", () => {
  for (const { actions } of ACTIONS) {
    for (const action of Object.keys(actions)) expect(say(action, {})).not.toMatch(/undefined|NaN/);
  }
});
