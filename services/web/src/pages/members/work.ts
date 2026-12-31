/** What another role means for the work that somebody has open. */
import type { Schemas } from "@/api/client";

type Detail = Pick<Schemas["MemberDetail"], "role" | "open_tasks" | "projects">;
type Role = Pick<Schemas["RoleOut"], "key" | "permissions">;

/**
 * How many tasks somebody has open in projects where another role lets them do less than now. The
 * same rule as role_in_project in access.py: a role that opens every project counts in all of
 * them, others only where people were added, and there a role for the project comes first.
 */
export function openWhereLess(member: Detail, next: string, roles: Role[]): number {
  const can = (key: string) => roles.find((r) => r.key === key)?.permissions ?? [];
  const inProject = (role: string, here: string | null) =>
    can(role).includes("projects.all") ? can(role) : can(here ?? role);
  const loses = (before: string[], after: string[]) =>
    ["task.annotate", "task.review"].some((p) => before.includes(p) && !after.includes(p));

  let added = 0;
  let affected = 0;
  for (const p of member.projects) {
    added += p.open_tasks;
    if (loses(inProject(member.role, p.role), inProject(next, p.role))) affected += p.open_tasks;
  }
  // The rest is in projects that only a role for every project opens.
  const after = can(next).includes("projects.all") ? can(next) : [];
  if (loses(can(member.role), after)) affected += member.open_tasks - added;
  return affected;
}
