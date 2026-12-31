/** Label schemas as tiles: what they look like at work, their classes in color, and who uses them. */
import type { ReactNode } from "react";
import { Link } from "react-router";
import type { Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import { ClassName, Cover, type Modality, Skeleton } from "@/ui";
import { TILES } from "../projects/Tile";
import type { LabelSchema } from "./edits";
import { SchemaPicture } from "./SchemaPicture";

type Project = Schemas["ProjectOut"];

/** On phones it lies on its side, so that several fit on the screen. */
export function SchemaTile({
  name,
  to,
  onClick,
  schema,
  modality,
  photo,
  badge,
  size,
  children,
  actions,
}: {
  name: string;
  /** Where it leads, or what it does. */
  to?: string;
  onClick?: () => void;
  /** Its beginning is enough. */
  schema: LabelSchema;
  modality?: Modality;
  photo?: string | null;
  badge?: ReactNode;
  /** How many there are of what the schema shows only the beginning of. */
  size: { classes: number; questions: number };
  /** The last line. */
  children?: ReactNode;
  actions?: ReactNode;
}) {
  const link =
    "min-w-0 truncate text-left font-[620] text-body after:absolute after:inset-0 after:rounded-md max-sm:line-clamp-2 max-sm:whitespace-normal";
  return (
    <li className="group relative flex min-w-0 gap-3 max-sm:items-center max-sm:gap-4 sm:flex-col">
      <SchemaPicture
        schema={schema}
        modality={modality}
        photo={photo}
        className="rounded-md transition-[scale,box-shadow] duration-400 group-hover:shadow-pop max-sm:aspect-4/3 max-sm:w-28 max-sm:shrink-0 max-sm:rounded-sm sm:group-hover:scale-[1.015]"
      />
      <div className="min-w-0 flex-1">
        <div className="flex min-h-6 items-center gap-2">
          {to ? (
            <Link to={to} viewTransition title={name} className={link}>
              {name}
            </Link>
          ) : (
            <button type="button" onClick={onClick} title={name} className={link}>
              {name}
            </button>
          )}
          {badge}
          {actions && <span className="relative z-1 -my-1 ml-auto">{actions}</span>}
        </div>
        <Says schema={schema} questions={size.questions} />
        <div className="mt-1.5 flex h-6 min-w-0 items-center justify-between gap-3 text-ink-3 text-small">
          {children && <span className="flex min-w-0 items-center gap-2">{children}</span>}
          <span className="num shrink-0">
            {[
              size.classes && plural(size.classes, "class", "classes"),
              size.questions && plural(size.questions, "question"),
            ]
              .filter(Boolean)
              .join(", ")}
          </span>
        </div>
      </div>
    </li>
  );
}

/** The first classes with their colors, or the first question, in one line. */
function Says({ schema, questions }: { schema: LabelSchema; questions: number }) {
  const classes = schema.classes ?? [];
  if (!classes.length) {
    const first = schema.questions?.[0]?.title;
    return (
      <p className="mt-0.5 truncate text-ink-2 text-small">
        {first ?? "Nothing in it yet"}
        {questions > 1 && <span className="text-ink-3"> and more</span>}
      </p>
    );
  }
  return (
    <p className="mt-0.5 flex h-5 min-w-0 flex-wrap gap-x-3 overflow-hidden text-ink-2 text-small">
      {classes.map((c) => (
        <ClassName key={c.id} name={c.name} color={c.color} />
      ))}
    </p>
  );
}

/** Who labels with it: the first project by name, with a picture of its data. */
export function UsedBy({ projects, total }: { projects: Project[]; total: number }) {
  const [first] = projects;
  if (!total) return <span className="truncate text-ink-3">Not used yet</span>;
  if (!first) return <span className="num">{plural(total, "project")}</span>;
  return (
    <>
      <span className="flex shrink-0 -space-x-1.5">
        {projects.slice(0, 3).map((p) => (
          <Cover
            key={p.id}
            looks={p.covers}
            modality={p.modality}
            room={1}
            className="size-5 rounded-[6px] ring-2 ring-canvas"
          />
        ))}
      </span>
      <span className="truncate">
        {first.name}
        {total > 1 && <span className="num"> and {total - 1} more</span>}
      </span>
    </>
  );
}

/** Has the shape of the tiles while they load. */
export const TileSkeletons = ({ count = 8, className }: { count?: number; className?: string }) => (
  <ul className={cn(TILES, className)}>
    {Array.from({ length: count }, (_, i) => (
      <li key={i} className="flex gap-3 max-sm:items-center max-sm:gap-4 sm:flex-col">
        <Skeleton className="aspect-16/10 h-auto w-full rounded-md max-sm:aspect-4/3 max-sm:w-28 max-sm:rounded-sm" />
        <div className="flex-1">
          <Skeleton className="w-3/5" />
          <Skeleton className="mt-3 h-3 w-4/5" />
        </div>
      </li>
    ))}
  </ul>
);
