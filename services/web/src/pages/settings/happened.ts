/** The audit log in sentences: what each kind of event says, and how events are grouped. */
import type { Schemas } from "@/api/client";
import { count, date, listed, plural } from "@/lib/format";

export type AuditEvent = Schemas["AuditEventOut"];
/** Text, or the name of something, which is shown stronger. */
export type Part = string | { name: string };

export interface Names {
  /** A role by its key. */
  role: (key: string) => string;
  /** Somebody by their email address. */
  person: (email: string) => string;
  personById: (id: string) => string;
}

type Say = (d: Detail, names: Names) => Part[];

/** Reads the detail of an event, whose shape depends on the action. */
class Detail {
  constructor(readonly event: AuditEvent) {}
  get = (key: string): unknown => this.event.detail[key];
  text = (key: string): string => {
    const value = this.get(key);
    return typeof value === "string" ? value : "";
  };
  list = (key: string): string[] => {
    const value = this.get(key);
    return Array.isArray(value) ? value.map(String) : [];
  };
  number = (key: string): number => Number(this.get(key) ?? 0);
  changed = (): Record<string, unknown> => {
    const value = this.get("changed");
    if (Array.isArray(value)) return Object.fromEntries(value.map((k) => [k, true]));
    return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  };
  /** What it was called then, or else what it is called now. */
  name = (): { name: string } => ({
    name: this.text("name") || this.event.target_name || "one that no longer exists",
  });
}

const named =
  (before: string, after = ""): Say =>
  (d) =>
    after ? [before, " ", d.name(), " ", after] : [before, " ", d.name()];

const CHANGES: Record<string, string> = {
  name: "the name",
  description: "the description",
  instructions: "the instructions",
  workflow: "how work is done",
  connection_id: "the bucket",
  priority: "the priority",
  due_at: "the due date",
  meta: "the metadata",
  tags: "the tags",
};

/** "changed the due date of X"; without details, "changed X". */
const changedParts =
  (what: string): Say =>
  (d) => {
    const changed = d.changed();
    if (changed.archived === true) return [`archived ${what}`, " ", d.name()];
    if (changed.archived === false) return [`took ${what}`, " ", d.name(), " out of the archive"];
    const rename = changed.name;
    if (Array.isArray(rename) && Object.keys(changed).length === 1) {
      return [
        `renamed ${what}`,
        " ",
        { name: String(rename[0]) },
        " to ",
        { name: String(rename[1]) },
      ];
    }
    const parts = Object.keys(changed).map((k) => CHANGES[k] ?? k.replaceAll("_", " "));
    return parts.length
      ? [`changed ${listed(parts)} of ${what}`, " ", d.name()]
      : [`changed ${what}`, " ", d.name()];
  };

const signedIn: Say = (d) => {
  const how: Record<string, string> = {
    setup: "set up this server and signed in",
    password: "signed in with a password",
    invitation: "accepted the invitation and signed in",
  };
  const said = d.text("how");
  return [
    how[said] ??
      (said
        ? `signed in with a password and ${/^[aeiou]/.test(said) ? "an" : "a"} ${said}`
        : "signed in"),
  ];
};

const ofProject = (d: Detail): Part[] =>
  d.text("project") ? [" of ", { name: d.text("project") }] : [];

const withTasks = (d: Detail): Part[] =>
  d.number("tasks") ? [` with ${plural(d.number("tasks"), "task")}`] : [];

/** Up to three people by their names, or how many they are. */
const these = (people: string[]): { name: string } => ({
  name: people.length > 3 ? plural(people.length, "person", "people") : listed(people),
});

/** What was done to many tasks: the words before them and after. */
const TASKS: Record<string, [string, string?]> = {
  unassign: ["took back"],
  prioritize: ["changed the priority of"],
  reopen: ["reopened"],
  send_to_review: ["sent", " to review"],
  accept: ["accepted"],
  return: ["sent", " back"],
  skip: ["skipped"],
  move: ["moved", " to another batch"],
  make_gold: ["made", " gold tasks"],
  decide_again: ["applied the settings of today to", " that waited for a review"],
  remove: ["removed"],
};

const editedTasks: Say = (d, names) => {
  const edit = (d.get("edit") ?? {}) as { action?: string; user_ids?: string[] };
  // A job had only begun when this was written, so nobody knew yet how many it would change.
  const tasks =
    typeof d.get("changed") === "number"
      ? plural(d.number("changed"), "task")
      : `at most ${plural(d.number("matched"), "task")}`;
  if (edit.action === "assign" || edit.action === "give") {
    const people = (edit.user_ids ?? []).map(names.personById);
    return [`gave ${tasks} in `, d.name(), " to ", these(people)];
  }
  const [before, after = ""] = TASKS[edit.action ?? ""] ?? ["changed"];
  return [`${before} ${tasks} in `, d.name(), after];
};

/** What became of the open tasks of somebody who left. */
const openTasks: Say = (d, names) => {
  const [given, returned] = [d.number("given_tasks"), d.number("returned_tasks")];
  return [
    ...(given
      ? [
          `, whose ${plural(given, "open task")} went to `,
          { name: names.personById(d.text("given_to")) },
        ]
      : []),
    ...(returned
      ? [
          given ? " and " : ", whose ",
          given ? `${count(returned)} back` : `${plural(returned, "open task")} went back`,
          " to the queue",
        ]
      : []),
  ];
};

/** Why a provider let nobody in; the entry itself holds the details. */
const REFUSED: Record<string, string> = {
  unavailable: "it is turned off",
  unreachable: "the provider did not answer",
  misconfigured: "the provider does not accept this app, or sends too little",
  denied: "the provider refused, or the person cancelled there",
  invalid: "the answer of the provider failed a security check",
  email_missing: "the provider sent no email address",
  email_unverified: "the provider has not verified the address",
  email_not_allowed: "the address is outside the allowed domains",
  not_invited: "only people who were invited can join",
  account_disabled: "the account cannot sign in any more",
  account_conflict: "the address belongs to another account of that provider",
} satisfies Partial<Record<Schemas["Refusal"], string>>;

const JOBS: Record<string, string> = {
  "batch.fill": "adding data to a project",
  "dataset.import": "an import",
  "duplicates.edit": "cleaning up duplicates",
  "items.edit": "a change to many items",
  "labels.import": "an import of labels",
  "labels.export": "an export",
  "area.label": "giving many tasks one answer",
  "area.undo": "taking back an answer for many tasks",
  "dataset.index": "preparing a dataset for search",
  "dataset.map": "making a map",
  "dataset.patients": "finding the scans of each patient",
  "objects.finish": "finishing pictures",
  "pictures.cut": "cutting pictures into pieces",
  "project.answer": "the answers of a project's own model",
  "project.learn": "learning from answers",
  "project.suggest": "a model run",
  "project.train": "training a model",
  "projects.move": "moving projects to another version of their label schema",
  "quality.recompute": "measuring quality",
  "samples.add": "adding an example project",
  "suggestions.accept": "accepting suggestions",
  "tasks.edit": "a change to many tasks",
};

/** Every action the server records, in groups for the filter. */
export const ACTIONS: { group: string; actions: Record<string, { name: string; say: Say }> }[] = [
  {
    group: "People and roles",
    actions: {
      "invitation.created": {
        name: "Invited somebody",
        say: (d, n) => [
          "invited ",
          { name: d.text("email") },
          " as ",
          { name: n.role(d.text("role")) },
        ],
      },
      "invitation.withdrawn": {
        name: "Withdrew an invitation",
        say: (d) => ["withdrew the invitation of ", { name: d.text("email") }],
      },
      "member.joined": {
        name: "Joined",
        say: (d, n) => [
          "joined as ",
          { name: n.role(d.text("role")) },
          ...(d.text("via") ? [" through ", { name: d.text("via") }] : []),
        ],
      },
      "member.role_changed": {
        name: "Gave somebody a role",
        say: (d, n) => [
          "gave ",
          { name: d.event.target_name || n.person(d.text("member")) },
          " the role ",
          { name: n.role(d.text("now")) },
          `, before it was ${n.role(d.text("was"))}`,
        ],
      },
      "member.team_changed": {
        name: "Put somebody into a team",
        say: (d, n) => {
          const people = these(d.list("emails").map(n.person));
          const team = d.text("team");
          return team
            ? ["put ", people, " into the team ", { name: team }]
            : ["took ", people, " out of their team"];
        },
      },
      "member.removed": {
        name: "Removed somebody",
        say: (d, n) => [
          "removed ",
          { name: d.event.target_name || n.person(d.text("member")) },
          ...openTasks(d, n),
        ],
      },
      "member.two_step_off": {
        name: "Turned off two-step sign-in of somebody",
        say: (d, n) => [
          "turned off two-step sign-in of ",
          { name: d.event.target_name || n.person(d.text("member")) },
        ],
      },
      "member.password_link": {
        name: "Made a link for a new password of somebody",
        say: (d, n) => [
          "made a link for a new password of ",
          { name: d.event.target_name || n.person(d.text("member")) },
        ],
      },
      "member.left": { name: "Left", say: () => ["left the organization"] },
      "role.created": { name: "Created a role", say: named("created the role") },
      "role.changed": {
        name: "Changed a role",
        say: (d) => {
          const was = (d.get("was") ?? {}) as { name?: string; permissions?: string[] };
          const now = (d.get("now") ?? {}) as { name?: string; permissions?: string[] };
          const more = now.permissions?.filter((p) => !was.permissions?.includes(p)).length ?? 0;
          const less = was.permissions?.filter((p) => !now.permissions?.includes(p)).length ?? 0;
          const what = [
            more && `${plural(more, "right")} more`,
            less && `${plural(less, "right")} less`,
            was.name !== now.name && `before, it was called ${was.name}`,
          ].filter(Boolean);
          return ["changed the role ", { name: now.name ?? "" }, `: ${what.join(", ")}`];
        },
      },
      "role.deleted": { name: "Deleted a role", say: named("deleted the role") },
    },
  },
  {
    group: "Projects",
    actions: {
      "project.created": { name: "Created a project", say: named("created the project") },
      "project.updated": { name: "Changed a project", say: changedParts("the project") },
      "project.deleted": { name: "Deleted a project", say: named("deleted the project") },
      "project.member_set": {
        name: "Added somebody to a project",
        say: (d, n) => [
          "added ",
          these((d.text("email") ? [d.text("email")] : d.list("emails")).map(n.person)),
          " to ",
          d.name(),
          ...(d.text("role") ? [" as ", { name: n.role(d.text("role")) }] : []),
        ],
      },
      "project.member_removed": {
        name: "Took somebody out of a project",
        say: (d, n) => [
          "took ",
          { name: n.person(d.text("email")) },
          " out of ",
          d.name(),
          ...openTasks(d, n),
        ],
      },
      "project.name_is": {
        name: "Said which member a name is",
        say: (d, n) => [
          "said that ",
          { name: d.text("called") },
          " is ",
          { name: n.person(d.text("email")) },
          ...withTasks(d),
          " in ",
          d.name(),
        ],
      },
      "project.schema_changed": {
        name: "Changed the label schema of a project",
        say: (d) => {
          const [from, to] = (d.get("versions") ?? []) as number[];
          if (!to) return ["changed the label schema of ", d.name()];
          return ["moved ", d.name(), ` from version ${from} to version ${to} of its label schema`];
        },
      },
      "project.words_changed": {
        name: "Changed what a model looks for",
        say: (d) => ["changed which words ", { name: d.text("model") }, " looks for in ", d.name()],
      },
      "batch.created": { name: "Added a batch", say: named("added the batch") },
      "batch.updated": { name: "Changed a batch", say: changedParts("the batch") },
      "batch.deleted": { name: "Deleted a batch", say: named("deleted the batch") },
      "tasks.edited": { name: "Changed many tasks", say: editedTasks },
      "pictures.cut": {
        name: "Cut pictures into pieces",
        say: (d) => ["cut pictures of ", d.name(), " into pieces"],
      },
      "gold.set": { name: "Made a gold task", say: () => ["made a task a gold task"] },
      "gold.cleared": {
        name: "Ended a gold task",
        say: () => ["made a gold task a normal task again"],
      },
      "quality.recomputed": {
        name: "Measured quality again",
        say: named("had the quality of", "measured again"),
      },
      "suggestions.started": {
        name: "Ran a model",
        say: (d) => ["had ", { name: d.text("model") }, " suggest labels in ", d.name()],
      },
      "learned.changed": {
        name: "Changed how a project's own model helps",
        say: named("changed how its own model helps in"),
      },
      "training.started": {
        name: "Trained a model",
        say: (d) => [
          "trained ",
          { name: d.text("model") },
          ` on ${plural(d.number("objects"), "label")} in ${plural(d.number("pictures"), "picture")} of `,
          d.name(),
        ],
      },
      "training.stopped": {
        name: "Stopped a training",
        say: (d) => ["ended the training of ", { name: d.text("model") }, " early in ", d.name()],
      },
      "training.downloaded": {
        name: "Downloaded a trained model",
        say: (d) => ["downloaded ", { name: d.text("model") }, " of ", d.name()],
      },
      "suggestions.compared": {
        name: "Had a model compared with people",
        say: (d) => [
          `gave people ${plural(d.number("n"), "task")} to compare with `,
          { name: d.text("origin") },
          " in ",
          d.name(),
        ],
      },
      "suggestions.accepted": {
        name: "Accepted suggestions",
        say: (d) => ["accepted suggestions of ", { name: d.text("origin") }, " in ", d.name()],
      },
      "answers.combined": {
        name: "Used everybody's answers",
        say: (d) => ["made everybody's answers final in ", d.name()],
      },
      "answers.combining_undone": {
        name: "Took everybody's answers back",
        say: (d) => ["took back what everybody's answers decided in ", d.name()],
      },
      "objects.finished": {
        name: "Finished pictures without opening them",
        say: (d) => [
          `finished ${plural(d.number("pictures"), "picture")} without opening them in `,
          d.name(),
          `: ${plural(d.number("checked"), "object")} checked, ${count(d.number("unchecked"))} as the model marked them`,
        ],
      },
      "area.labeled": {
        name: "Gave many tasks one answer",
        say: (d) => {
          const [first, corrected] = [d.number("n"), d.number("corrected")];
          const did = [
            first && `gave ${plural(first, "task")} the same labels`,
            corrected && `corrected ${plural(corrected, "task")} to the same answer`,
          ];
          return [`${did.filter(Boolean).join(" and ")} in `, d.name()];
        },
      },
      "area.undone": {
        name: "Took back an answer for many tasks",
        say: (d) => [
          `took back an answer that ${plural(d.number("n"), "task")} had got together in `,
          d.name(),
        ],
      },
    },
  },
  {
    group: "Data and labels",
    actions: {
      "dataset.created": { name: "Created a dataset", say: named("created the dataset") },
      "dataset.updated": { name: "Changed a dataset", say: changedParts("the dataset") },
      "dataset.deleted": { name: "Deleted a dataset", say: named("deleted the dataset") },
      "dataset.imported": { name: "Imported data", say: named("imported data into") },
      "items.deleted": {
        name: "Deleted items",
        say: (d) => [`deleted ${plural(d.number("count"), "item")} from `, d.name()],
      },
      "items.tagged": {
        name: "Tagged items",
        say: (d) => [`tagged ${plural(d.number("count"), "item")} in `, d.name()],
      },
      "items.untagged": {
        name: "Removed tags from items",
        say: (d) => [`removed tags from ${plural(d.number("count"), "item")} in `, d.name()],
      },
      "items.described": {
        name: "Changed metadata of items",
        say: (d) => [`changed metadata of ${plural(d.number("count"), "item")} in `, d.name()],
      },
      "items.kept": {
        name: "Kept duplicates",
        say: (d) => [`kept ${plural(d.number("count"), "item")} that look the same in `, d.name()],
      },
      "items.restored": {
        name: "Took back a change of items",
        say: (d) => [`took back a change of ${plural(d.number("count"), "item")} in `, d.name()],
      },
      "item.updated": {
        name: "Changed an item",
        say: (d) => ["changed the item ", { name: d.text("key") }],
      },
      "ontology.created": {
        name: "Created a label schema",
        say: named("created the label schema"),
      },
      "ontology.updated": { name: "Renamed a label schema", say: changedParts("the label schema") },
      "ontology.published": {
        name: "Published a label schema",
        say: (d) => [
          `published version ${count(d.number("version"))} of the label schema `,
          d.name(),
        ],
      },
      "ontology.draft_discarded": {
        name: "Discarded a draft",
        say: named("discarded the draft of the label schema"),
      },
      "ontology.deleted": {
        name: "Deleted a label schema",
        say: named("deleted the label schema"),
      },
      "labels.imported": { name: "Imported labels", say: named("imported labels into") },
      "export.created": {
        name: "Exported labels",
        say: (d) => ["exported labels", ...ofProject(d), " as ", d.name()],
      },
      "export.downloaded": {
        name: "Downloaded an export",
        say: (d) => ["downloaded the export ", d.name(), ...ofProject(d), ...withTasks(d)],
      },
      "export.deleted": {
        name: "Deleted an export",
        say: (d) => ["deleted the export ", d.name(), ...ofProject(d)],
      },
      "agreement.downloaded": {
        name: "Downloaded agreement for a paper",
        say: named("downloaded the agreement between people in"),
      },
      "report.downloaded": {
        name: "Downloaded the report about people",
        say: (d, n) => [
          "downloaded the report about ",
          ...(d.text("user_id") ? [{ name: n.personById(d.text("user_id")) }] : ["people"]),
          ...(d.text("team") ? [" of ", { name: d.text("team") }] : []),
          ...(d.text("project") ? [" in ", { name: d.text("project") }] : []),
          ...(d.text("since")
            ? [`, ${date(`${d.text("since")}T00:00`)} to ${date(`${d.text("until")}T00:00`)}`]
            : []),
        ],
      },
      "job.cancelled": {
        name: "Stopped background work",
        say: (d) => [`stopped ${JOBS[d.text("kind")] ?? "background work"}`],
      },
    },
  },
  {
    group: "Signing in",
    actions: {
      "account.signed_in": { name: "Signed in", say: signedIn },
      "account.sign_in_failed": {
        name: "Failed to sign in",
        say: (d) => [
          `had a sign-in refused because of a wrong ${d.text("how") === "code" ? "code" : "password"}`,
        ],
      },
      "sso.signed_in": {
        name: "Signed in with single sign-on",
        say: (d) => ["signed in through ", d.name()],
      },
      "sso.sign_in_failed": {
        name: "Was refused by single sign-on",
        say: (d) => [
          "could not sign in through ",
          d.name(),
          `, because ${REFUSED[d.text("reason")] ?? "something went wrong"}`,
        ],
      },
      "account.email_changed": {
        name: "Changed their email address",
        say: (d) => [
          d.text("by")
            ? "got another email address on the command line of the server, "
            : "changed their email address from ",
          { name: d.text("was") },
          d.text("by") ? " before and now " : " to ",
          { name: d.text("now") },
        ],
      },
      "account.password_changed": {
        name: "Changed their password",
        say: () => ["changed their password"],
      },
      "account.password_reset": {
        name: "Reset their password",
        say: () => ["set a new password with a reset link"],
      },
      "account.reset_link": {
        name: "Got a reset link",
        say: () => ["got a link to set a new password, made on the command line of the server"],
      },
      "account.mfa_enabled": {
        name: "Turned on two-step sign-in",
        say: () => ["turned on two-step sign-in"],
      },
      "account.mfa_disabled": {
        name: "Turned off two-step sign-in",
        say: (d) =>
          d.text("by")
            ? ["had two-step sign-in turned off on the command line of the server"]
            : ["turned off two-step sign-in"],
      },
      "account.disabled": {
        name: "Account disabled",
        say: () => ["was shut out on the command line of the server"],
      },
      "account.forgotten": {
        name: "Person forgotten",
        say: (d) => [
          "was forgotten on the command line of the server",
          ...(d.number("returned_tasks")
            ? [`. ${plural(d.number("returned_tasks"), "open task")} went back to the queue`]
            : []),
        ],
      },
      "account.enabled": {
        name: "Account enabled again",
        say: () => ["was let in again on the command line of the server"],
      },
      "account.session_ended": {
        name: "Signed out another device",
        say: () => ["signed out another device"],
      },
      "account.renamed": {
        name: "Changed their name",
        say: (d) => [
          "changed their name from ",
          { name: d.text("was") },
          " to ",
          { name: d.text("now") },
        ],
      },
    },
  },
  {
    group: "Organization and connections",
    actions: {
      "organization.created": {
        name: "Created the organization",
        say: () => ["created the organization"],
      },
      "organization.renamed": {
        name: "Renamed the organization",
        say: (d) => [
          "renamed the organization from ",
          { name: d.text("was") },
          " to ",
          { name: d.text("now") },
        ],
      },
      "audit.downloaded": {
        name: "Downloaded this log",
        say: (d) => {
          const filters = Object.keys((d.get("filters") ?? {}) as object).length;
          return [filters ? "downloaded a part of this log" : "downloaded this log"];
        },
      },
      "sso.created": { name: "Added a sign-in provider", say: named("added the sign-in provider") },
      "sso.updated": {
        name: "Changed a sign-in provider",
        say: (d) => [
          "changed the sign-in provider ",
          d.name(),
          `, which is ${d.get("enabled") ? "on" : "off"}`,
          ...(d.get("provider_changed") ? [". It leads to another provider now"] : []),
          ...(d.get("secret_changed") ? [". It has a new secret"] : []),
        ],
      },
      "sso.deleted": {
        name: "Removed a sign-in provider",
        say: named("removed the sign-in provider"),
      },
      "sso.policy_changed": {
        name: "Required single sign-on, or stopped",
        say: (d) => [
          d.get("required")
            ? "made everybody sign in with single sign-on"
            : "stopped requiring single sign-on",
        ],
      },
      "two_step.policy_changed": {
        name: "Required two-step sign-in, or stopped",
        say: (d) => [
          d.get("required")
            ? "made everybody use two-step sign-in"
            : "stopped requiring two-step sign-in",
        ],
      },
      "api_key.created": {
        name: "Created an API key",
        say: (d, n) => [
          "created the API key ",
          d.name(),
          " with the role ",
          { name: n.role(d.text("role")) },
        ],
      },
      "api_key.changed": {
        name: "Changed what an API key may do",
        say: (d, n) => {
          const [was, now] = [d.text("was"), d.text("now")];
          const added = (d.get("added_to") ?? []) as string[];
          const removed = (d.get("removed_from") ?? []) as string[];
          return [
            "changed the API key ",
            d.name(),
            ...(was === now
              ? []
              : [" to the role ", { name: n.role(now) }, `, before it was ${n.role(was)}`]),
            ...(added.length ? [`. It was added to ${listed(added)}`] : []),
            ...(removed.length ? [`. It was taken out of ${listed(removed)}`] : []),
          ];
        },
      },
      "api_key.revoked": { name: "Revoked an API key", say: named("revoked the API key") },
      "storage.created": {
        name: "Connected a bucket",
        say: (d) => ["connected the bucket ", { name: d.text("bucket") }],
      },
      "storage.updated": {
        name: "Changed a bucket",
        say: (d) => [
          "changed the connection to the bucket ",
          d.name(),
          ...(d.get("new_credentials") ? [", with new credentials"] : []),
        ],
      },
      "storage.deleted": { name: "Disconnected a bucket", say: named("disconnected the bucket") },
      "model.created": { name: "Connected a model", say: named("connected the model") },
      "model.updated": { name: "Changed a model", say: named("changed the model") },
      "model.deleted": { name: "Disconnected a model", say: named("disconnected the model") },
      "webhook.created": {
        name: "Added a webhook",
        say: (d) => ["added a webhook to ", { name: d.text("url") }],
      },
      "webhook.updated": {
        name: "Changed a webhook",
        say: (d) => ["changed the webhook to ", { name: d.text("url") }],
      },
      "webhook.deleted": {
        name: "Deleted a webhook",
        say: (d) => ["deleted the webhook to ", { name: d.text("url") }],
      },
    },
  },
];

const BY_ACTION = new Map(ACTIONS.flatMap((g) => Object.entries(g.actions)));

/** What an action is called in the filter. */
export const actionName = (action: string): string => BY_ACTION.get(action)?.name ?? action;

/** What happened, to go after the name of who did it. */
export function sentence(event: AuditEvent, names: Names): Part[] {
  const known = BY_ACTION.get(event.action);
  if (known) return known.say(new Detail(event), names);
  // An action that a newer server records.
  const words = event.action.replace(/[._]/g, " ");
  return event.target_name ? [`${words}: `, { name: event.target_name }] : [words];
}
