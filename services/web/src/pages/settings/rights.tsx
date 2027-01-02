/** Roles and rights in words, and the menu that gives somebody a role. */
import { api, type Permission, type Schemas } from "@/api/client";
import { listed, plural } from "@/lib/format";
import { useOrg } from "@/shell/me";
import { Select } from "@/ui";

export type Role = Schemas["RoleOut"];

interface Right {
  id: Permission;
  /** What people with it can do. */
  name: string;
  hint?: string;
}

/** All rights, grouped by what they are about. "member" is left out, because everybody has it. */
export const RIGHTS: { group: string; rights: Right[] }[] = [
  {
    group: "Labeling",
    rights: [
      { id: "task.annotate", name: "Label tasks" },
      {
        id: "task.review",
        name: "Review what others labeled",
        hint: "Accept it, correct it or send it back.",
      },
    ],
  },
  {
    group: "Projects",
    rights: [
      {
        id: "project.read",
        name: "Look at all tasks of a project",
        hint: "Without it, people see only the tasks they work on.",
      },
      {
        id: "projects.all",
        name: "Open every project",
        hint: "Without it, only projects they were added to.",
      },
      { id: "project.create", name: "Start new projects" },
      {
        id: "project.manage",
        name: "Run projects",
        hint: "Their people, tasks, models and settings.",
      },
      { id: "analytics.read", name: "See quality and how much everybody did" },
    ],
  },
  {
    group: "Data",
    rights: [
      { id: "data.read", name: "Look at datasets and their files" },
      { id: "data.write", name: "Add, change and delete data" },
      { id: "ontology.write", name: "Create and change label schemas" },
      { id: "labels.export", name: "Export labels", hint: "Take the results out of OpenAnnotate." },
    ],
  },
  {
    group: "Organization",
    rights: [
      {
        id: "members.manage",
        name: "Invite and remove people, and give them roles",
        hint: "Never a role that allows more than their own.",
      },
      { id: "keys.manage", name: "Create API keys for programs" },
      { id: "integrations.manage", name: "Connect storage, models and webhooks" },
      { id: "audit.read", name: "Read the audit log" },
      {
        id: "org.manage",
        name: "Set up single sign-on, rename or delete the organization",
      },
    ],
  },
];

const BUILT_IN: Record<string, string> = {
  owner: "Everything, also single sign-on and deleting the organization",
  admin: "Everything except single sign-on and deleting the organization",
  manager: "Runs every project, with its data, people and exports",
  reviewer: "Labels, and checks what others labeled, in their projects",
  annotator: "Labels in the projects they are added to",
  viewer: "Sees every project, dataset and number, and changes nothing",
  guest: "Sees the projects they are added to, such as a customer, and changes nothing",
};

/** "3 members and 1 API key", or nothing when nobody has the role. */
export const holdersOf = (role: Role): string =>
  listed([
    ...(role.member_count ? [plural(role.member_count, "member")] : []),
    ...(role.key_count ? [plural(role.key_count, "API key")] : []),
  ]);

/** What a role is for, in a sentence. */
export function aboutRole(role: Role): string {
  const known = role.built_in ? BUILT_IN[role.key] : undefined;
  if (known) return known;
  const names = RIGHTS.flatMap((g) => g.rights).filter((r) => role.permissions.includes(r.id));
  if (!names.length) return "Allows nothing yet";
  const more = names.length - 2;
  const shown = names.slice(0, 2).map((r) => r.name);
  const words = shown.join(", ").toLowerCase().replace("api ", "API ");
  return words.charAt(0).toUpperCase() + words.slice(1) + (more > 0 ? ` and ${more} more` : "");
}

/** A deleted role is known only by its key: "vendor-lead-3fa91c" → "Vendor lead". */
function nameFromKey(key: string): string {
  const words = key.replace(/-[0-9a-f]{6}$/, "").replaceAll("-", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The roles of the organization, their names, and which of them the person may give. */
export function useRoles() {
  const org = useOrg();
  const { data, error, refetch } = api.useQuery("get", "/orgs/{org_id}/roles", {
    params: { path: { org_id: org.id } },
  });
  const roles = data ?? [];
  return {
    data,
    error,
    refetch,
    roles,
    nameOf: (key: string) => roles.find((r) => r.key === key)?.name ?? nameFromKey(key),
    canGive: (key: string) => {
      const role = roles.find((r) => r.key === key);
      const holdsAll = role?.permissions.every((p) => org.permissions.includes(p));
      return !!holdsAll && (key !== "owner" || org.role === "owner");
    },
  };
}

/** Chooses a role. Those that allow more than the person may give are shown and closed. */
export function RoleSelect({
  value,
  onChange,
  size,
  not = [],
  none,
  className,
  placeholder,
  "aria-label": label,
}: {
  value: string;
  onChange: (role: string) => void;
  size?: "xs" | "sm" | "md";
  /** Roles that make no sense here. */
  not?: string[];
  /** What choosing no role is called, and what it means. Its value is empty. */
  none?: [label: string, description: string];
  className?: string;
  placeholder?: string;
  "aria-label"?: string;
}) {
  const { roles, canGive } = useRoles();
  return (
    <Select
      aria-label={label}
      value={value}
      onChange={onChange}
      size={size}
      className={className}
      placeholder={placeholder}
      options={[
        ...(none ? [{ value: "", label: none[0], description: none[1] }] : []),
        ...roles
          .filter((r) => !not.includes(r.key))
          .map((r) => ({
            value: r.key,
            label: r.name,
            description: canGive(r.key) ? aboutRole(r) : "Allows more than your own role",
            disabled: !canGive(r.key),
          })),
      ]}
    />
  );
}
