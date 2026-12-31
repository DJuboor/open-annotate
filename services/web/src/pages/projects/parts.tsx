/** Small pieces that several pages of a project use. */
import { useEffect, useState } from "react";
import type { Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { date, plural } from "@/lib/format";
import { Avatar, Badge, Cover, Input, Tooltip } from "@/ui";
import { daysSince } from "./dates";

/** A whole number with its unit. It takes effect on Enter or when the field is left. */
export function Amount({
  value,
  onChange,
  min,
  max,
  unit,
  live = false,
  className,
  "aria-label": label,
}: {
  value: number;
  onChange: (value: number) => void;
  min: number;
  max: number;
  unit?: string;
  /** Takes effect while somebody types, for forms that are saved as a whole. */
  live?: boolean;
  /** Of the field. */
  className?: string;
  "aria-label": string;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const read = (from: string) => {
    const n = Math.round(Number(from));
    return from.trim() && n >= min && n <= max ? n : null;
  };
  const finish = () => {
    const typed = Math.round(Number(text));
    const next = text.trim() ? Math.min(max, Math.max(min, typed || 0)) : value;
    setText(String(next));
    if (next !== value) onChange(next);
  };
  return (
    <span className="inline-flex items-center gap-2 text-small">
      <Input
        type="number"
        inputMode="numeric"
        aria-label={label}
        className={cn("num w-20 text-right", max > 99_999 && "w-28", className)}
        min={min}
        max={max}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          const n = read(e.target.value);
          if (live && n !== null) onChange(n);
        }}
        onBlur={finish}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          finish();
        }}
      />
      {unit && <span className="text-ink-2">{unit}</span>}
    </span>
  );
}

/** A due date, and how late it is while there is work left. */
export function Due({ at, open }: { at: string | null; open: boolean }) {
  if (!at) return <span className="text-ink-4">–</span>;
  const days = daysSince(at);
  if (!open || days < 0) return <span className="whitespace-nowrap">{date(at)}</span>;
  return (
    <Tooltip content={`Was due ${date(at)}`}>
      <span>
        <Badge tone="warn">{days === 0 ? "Due today" : `${plural(days, "day")} late`}</Badge>
      </span>
    </Tooltip>
  );
}

/** A few faces, and how many more there are. */
export function Faces({
  people,
  total = people.length,
  className,
}: {
  people: Schemas["UserRef"][];
  total?: number;
  className?: string;
}) {
  if (!total) return <span className="text-ink-4">–</span>;
  const shown = people.slice(0, total > 5 ? 4 : 5);
  return (
    <span
      title={people.map((p) => p.name).join(", ")}
      className={cn("inline-flex items-center", className)}
    >
      {shown.map((p) => (
        <span key={p.id} className="mr-0.5">
          <Avatar name={p.name} size="sm" isOnlyName={!p.has_account} />
        </span>
      ))}
      <span className="num ml-1 text-ink-3">
        {total > shown.length && `+${total - shown.length}`}
      </span>
      <span className="sr-only">{people.map((p) => p.name).join(", ")}</span>
    </span>
  );
}

/** A project in a list to choose from: one of its items, and its name. */
export const ProjectChoice = ({
  project: p,
}: {
  project: Pick<Schemas["ProjectOut"], "name" | "covers" | "modality">;
}) => (
  <span className="flex min-w-0 items-center gap-3 py-0.5">
    <Cover looks={p.covers} modality={p.modality} room={1} className="h-9 w-12 rounded-xs" />
    <span className="truncate font-[540] text-body">{p.name}</span>
  </span>
);

/** A person in a list to choose from, with the address, because names are alike. */
export const PersonChoice = ({
  user,
}: {
  user: Schemas["UserRef"] | { name: string; email: string };
}) => (
  <span className="flex min-w-0 items-center gap-3 py-0.5">
    <Avatar name={user.name} size="md" />
    <span className="min-w-0">
      <span className="block truncate font-[540] text-body">{user.name}</span>
      {user.email !== user.name && (
        <span className="block truncate text-caption text-ink-3">{user.email}</span>
      )}
    </span>
  </span>
);

/** The task list of a project with these filters. Others link there with the same names. */
export function tasksAt(
  projectId: string,
  filters: Record<string, string | string[] | null | undefined> = {},
): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(filters))
    for (const v of [value ?? []].flat()) query.append(name, v);
  return `/projects/${projectId}/tasks${query.size ? `?${query}` : ""}`;
}
