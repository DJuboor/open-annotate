/** Roles next to each other, so it is plain what one allows that another does not. */
import { Check, Minus } from "lucide-react";
import { Fragment, useState } from "react";
import { DOCKED, useMedia } from "@/lib/media";
import { Select } from "@/ui";
import { holdersOf, RIGHTS, type Role } from "../rights";

export function Compare({ roles, onOpen }: { roles: Role[]; onOpen: (role: Role) => void }) {
  const isPhone = useMedia(DOCKED);
  const [two, setTwo] = useState(["manager", "reviewer"]);
  if (!isPhone) return <Table roles={roles} onOpen={onOpen} />;
  const shown = two.map((key, i) => roles.find((r) => r.key === key) ?? roles[i]!);
  return (
    <>
      <div className="sticky top-0 z-3 -mx-4 grid grid-cols-2 gap-2 bg-canvas px-4 py-2">
        {shown.map((role, i) => (
          <Select
            key={i}
            aria-label={i ? "Second role" : "First role"}
            value={role.key}
            onChange={(key) => setTwo(two.with(i, key))}
            options={roles.map((r) => ({ value: r.key, label: r.name }))}
          />
        ))}
      </div>
      {RIGHTS.map(({ group, rights }) => (
        <section key={group} className="mt-6">
          <h2 className="font-[600] text-body">{group}</h2>
          <ul className="divide-y divide-line">
            {rights.map((right) => (
              <li key={right.id} className="py-3">
                <p className="text-body">{right.name}</p>
                <p className="mt-1 grid grid-cols-2 gap-2 text-small">
                  {shown.map((role, i) => (
                    <span key={i} className="flex items-center gap-1.5 truncate">
                      <Has role={role} right={right.id} />
                      <span aria-hidden className="truncate text-ink-3">
                        {role.name}
                      </span>
                    </span>
                  ))}
                </p>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

function Has({ role, right }: { role: Role; right: Role["permissions"][number] }) {
  return role.permissions.includes(right) ? (
    <Check className="size-4 shrink-0 text-good" role="img" aria-label={`${role.name}: yes`} />
  ) : (
    <Minus className="size-4 shrink-0 text-ink-4" role="img" aria-label={`${role.name}: no`} />
  );
}

function Table({ roles, onOpen }: { roles: Role[]; onOpen: (role: Role) => void }) {
  return (
    <div className="scroll-x">
      <table className="w-full border-separate border-spacing-0 text-small">
        <thead>
          <tr>
            <th scope="col" className="sticky left-0 z-2 min-w-72 border-b bg-canvas">
              <span className="sr-only">What it allows</span>
            </th>
            {roles.map((role) => (
              <th
                key={role.key}
                scope="col"
                className="min-w-26 max-w-36 border-b px-2 pb-3 text-left align-bottom font-normal"
              >
                <button
                  type="button"
                  onClick={() => onOpen(role)}
                  className="line-clamp-3 rounded-xs text-left font-[600] [overflow-wrap:anywhere] hover:underline"
                >
                  {role.name}
                </button>
                <span className="num text-caption text-ink-3">
                  {holdersOf(role) || "Nobody has it"}
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {RIGHTS.map(({ group, rights }) => (
            <Fragment key={group}>
              <tr>
                <th
                  scope="rowgroup"
                  className="sticky left-0 z-1 bg-canvas pt-6 pb-1.5 text-left font-[600]"
                >
                  {group}
                </th>
                <td colSpan={roles.length} />
              </tr>
              {rights.map((right) => (
                <tr key={right.id} className="group">
                  <th
                    scope="row"
                    className="sticky left-0 z-1 border-b bg-canvas py-2.5 pr-4 text-left font-normal group-hover:bg-hover"
                  >
                    {right.name}
                    {right.hint && (
                      <span className="block text-caption text-ink-3">{right.hint}</span>
                    )}
                  </th>
                  {roles.map((role) => (
                    <td key={role.key} className="border-b px-2 group-hover:bg-hover">
                      <Has role={role} right={right.id} />
                    </td>
                  ))}
                </tr>
              ))}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}
