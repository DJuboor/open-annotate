/** Teams: an office, a shift or a supplier to tell people apart by. One exists while somebody has it. */
import type { Schemas } from "@/api/client";
import { count } from "@/lib/format";
import { Combobox } from "@/ui";

/** In the address of a page: those who are in none. */
export const NO_TEAM = "-";

export interface Team {
  name: string;
  people: number;
}

/** The teams there are and how many people each has, by name. */
export function teamsOf(members: Pick<Schemas["MemberOut"], "team">[]): Team[] {
  const people = new Map<string, number>();
  for (const { team } of members) if (team) people.set(team, (people.get(team) ?? 0) + 1);
  return [...people]
    .map(([name, n]) => ({ name, people: n }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The teams to choose from, and none of them. */
export const teamOptions = (teams: Team[]) => [
  ...teams.map((t) => ({
    value: t.name,
    text: t.name,
    note: t.people ? count(t.people) : undefined,
  })),
  { value: "", text: "No team" },
];

/** A field for the team of somebody. It takes a new name as well. */
export function TeamField({
  value,
  teams,
  onChange,
  ...props
}: {
  value: string | null;
  teams: Team[];
  onChange: (team: string | null) => void;
  className?: string;
  "aria-label"?: string;
}) {
  const known = !value || teams.some((t) => t.name === value);
  return (
    <Combobox
      {...props}
      value={value ?? ""}
      options={teamOptions(known ? teams : [...teams, { name: value, people: 0 }])}
      placeholder="No team"
      searchPlaceholder="Find a team or name a new one"
      onChange={(team) => onChange(team || null)}
      onCreate={onChange}
    />
  );
}
