/** Who gave an answer: small faces at the answer itself, for somebody who decides between them. */
import { Sparkles } from "lucide-react";
import { cn } from "@/lib/cn";
import { Avatar } from "@/ui";
import { useEditor } from "../context";
import type { Said } from "./others";

/** The faces of those who said the same. While somebody looks at one person's labels, only theirs. */
export function Faces({
  of,
  most = 4,
  className,
}: {
  of: Said[];
  most?: number;
  className?: string;
}) {
  const chosen = useEditor((s) => s.comparing);
  const all = chosen ? of.filter((s) => s.who.id === chosen) : of;
  const people = all.filter((s) => !s.who.isModel);
  if (!of.length) return null;
  return (
    <span aria-hidden className={cn("flex items-center justify-center gap-px", className)}>
      {people.length > most ? (
        <span className="num grid h-4 min-w-4 place-items-center rounded-full bg-surface px-1 font-[640] text-[0.65625rem] text-ink-2 leading-none shadow-[inset_0_0_0_1px_var(--line-2)]">
          {people.length}
        </span>
      ) : (
        people.map(({ who }) => <Avatar key={who.id} name={who.name} size="xs" />)
      )}
      {all.length > people.length && <Sparkles className="size-3 opacity-70" />}
    </span>
  );
}

/** The names behind the faces. */
export const namesOf = (said: Said[]): string => said.map((s) => s.who.name).join(", ");
