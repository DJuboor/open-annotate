/** The metadata a project shows to people who label, such as the prompt a video was made from. */
import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { cn } from "@/lib/cn";
import { markable } from "@/lib/labels";
import { useEditor } from "../context";
import { PanelSection } from "./Section";

/** The chosen fields this item has, in the order they were chosen. */
export function useAbout(): { name: string; text: string }[] {
  const names = useEditor((s) => s.workspace.project.workflow.shown_fields);
  const metadata = useEditor((s) => s.workspace.item.metadata);
  return (names ?? []).flatMap((name) => {
    const value = metadata[name];
    if (value == null || value === "") return [];
    return { name: name.replaceAll("_", " "), text: inWords(value) };
  });
}

const inWords = (value: unknown): string => {
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) return value.map(inWords).join(", ");
  return typeof value === "object" ? JSON.stringify(value, null, 2) : String(value);
};

function Fields({ className }: { className?: string }) {
  return (
    <dl className={cn("space-y-2.5", className)}>
      {useAbout().map(({ name, text }) => (
        <div key={name}>
          <dt className="text-caption text-ink-3 first-letter:uppercase">{name}</dt>
          <dd className="select-text whitespace-pre-wrap break-words">
            {/^https?:\/\/\S+$/.test(text) ? (
              <a
                href={text}
                target="_blank"
                rel="noreferrer"
                className="underline underline-offset-3"
              >
                {text}
              </a>
            ) : (
              text
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** At the top of the panel. */
export function About() {
  if (!useAbout().length) return null;
  return (
    <PanelSection title="About it">
      <Fields className="max-h-64 overflow-y-auto px-4 pb-3.5" />
    </PanelSection>
  );
}

/** Above the work, where no panel is in sight: a few lines, and everything after a tap. */
export function AboutStrip() {
  const [open, setOpen] = useState(false);
  const [first, ...more] = useAbout();
  // Where nothing is marked, the picture needs less room and the text is what is judged.
  const isRead = useEditor((s) => !markable(s.workspace.label_schema).length);
  if (!first) return null;
  return (
    <section aria-label="About it" className="shrink-0 border-b bg-surface">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full items-start gap-2 px-4 py-2.5 text-left"
      >
        {open ? (
          <Fields className="max-h-[40dvh] min-w-0 flex-1 overflow-y-auto" />
        ) : (
          <span className={cn("min-w-0 flex-1", isRead ? "line-clamp-6" : "line-clamp-2")}>
            <span className="mr-1.5 text-ink-3 capitalize">{first.name}</span>
            {first.text}
          </span>
        )}
        {(open || more.length > 0 || first.text.length > (isRead ? 240 : 80)) && (
          <ChevronDown
            aria-hidden
            className={cn("mt-0.5 size-4 shrink-0 text-ink-3", open && "rotate-180")}
          />
        )}
      </button>
    </section>
  );
}
