/** Who the people in a file are here, for a project that moves and for labels that are imported. */
import type { Schemas } from "@/api/client";
import { count, plural } from "@/lib/format";
import { Avatar, Combobox, type Option, Person } from "@/ui";
import { usePeople } from "../people";
import { useFew } from "../quality/shared";

type Found = Schemas["ImportPerson"];
/** The id of a member by what the file calls them, or null for nobody here. */
export type Said = Record<string, string | null>;

/** "nobody": people who are only a name here. */
const NOBODY = "nobody";

/** The members of the organization to choose one from. */
export function useMembers(): Option[] {
  return usePeople().people.map(({ user }) => ({
    value: user.id,
    text: `${user.name} ${user.email}`,
    label: <Person user={user} />,
    hint: user.email,
  }));
}

export function Who({
  people,
  total,
  said,
  onSay,
}: {
  people: Found[];
  /** How many there are, when only some of them are listed. */
  total: number;
  said: Said;
  onSay: (said: Said) => void;
}) {
  const members = useMembers();
  const { few, more } = useFew(people, 5);
  const options = [{ value: NOBODY, text: "Not a member" }, ...members];
  return (
    <div>
      <div className="flex gap-4 border-line border-b pb-2 text-ink-3 text-small max-sm:hidden">
        <span className="flex-1">Name in the file</span>
        <span>Items</span>
        <span className="w-56">Who is this?</span>
      </div>
      <ul className="divide-y divide-line">
        {few.map(({ name, items, user }) => {
          const known = user?.has_account ? user : null;
          const chosen = name in said ? said[name] : known?.id;
          return (
            <li key={name} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2.5 text-body">
              <span className="flex min-w-0 flex-1 items-center gap-2.5">
                <Avatar name={name} size="sm" isOnlyName={!chosen} />
                <span className="truncate" title={name}>
                  {name}
                </span>
              </span>
              <span className="num text-ink-2">
                {count(items)}
                <span className="sm:hidden"> {items === 1 ? "item" : "items"}</span>
              </span>
              <Combobox
                className="w-56 max-sm:w-full"
                aria-label={`Who is ${name}?`}
                value={chosen ?? NOBODY}
                // Somebody can have labeled here and have left the organization since.
                options={
                  known && !members.some((m) => m.value === known.id)
                    ? [...options, { value: known.id, text: known.name }]
                    : options
                }
                onChange={(id) => onSay({ ...said, [name]: id === NOBODY ? null : id })}
              />
            </li>
          );
        })}
      </ul>
      {more}
      {total > people.length && (
        <p className="num mt-3 text-ink-3 text-small">
          And {plural(total - people.length, "person", "people")} more who labeled less.
        </p>
      )}
    </div>
  );
}
