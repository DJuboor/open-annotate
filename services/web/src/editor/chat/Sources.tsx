/** The documents and the reference that belong to a conversation, to read beside it. */
import { ExternalLink } from "lucide-react";
import { cn } from "@/lib/cn";
import { Asks } from "./Asks";
import { Reading } from "./Body";
import { isShort, type Source } from "./content";
import { useChat, useFocus, useReveal } from "./context";
import { Answered } from "./Responses";

/**
 * A reference of a line or two, next to what was asked: at the top of the panel, where it stays in
 * view, or in the text where no panel is open.
 */
export function ShortReference({ inline, className }: { inline: boolean; className?: string }) {
  const { content } = useChat();
  if (!inline || !isShort(content)) return null;
  return (
    <section aria-label="Reference answer" className={className}>
      <h2 className="font-[560] text-caption text-ink-3">Reference answer</h2>
      <Reading text={content.reference!} />
    </section>
  );
}

export function Sources({ className }: { className?: string }) {
  const { content, flow } = useChat();
  const { context, reference } = content;
  const focused = useFocus((f) => f.part);
  return (
    <aside className={cn("flex min-h-0 flex-col bg-surface", className)} aria-label="Documents">
      {context.length > 1 && (
        <nav className="flex shrink-0 flex-wrap gap-1 border-b px-2 py-1.5" aria-label="Documents">
          {context.map((source, i) => (
            <button
              key={i}
              type="button"
              title={source.title ?? undefined}
              aria-current={focused === `context/${i}` || undefined}
              onClick={() => flow.goTo(`context/${i}`)}
              className="num flex h-7 min-w-9 items-center justify-center gap-1.5 rounded-sm px-2 text-ink-2 hover:bg-hover aria-[current]:bg-pressed aria-[current]:text-ink"
            >
              {i + 1}
              <Answered part={`context/${i}`} />
            </button>
          ))}
        </nav>
      )}
      <div className="min-h-0 flex-1 divide-y overflow-y-auto" data-scroll>
        {reference && (
          <section className="px-4 py-4">
            <h2 className="mb-1.5 font-medium text-ink-2">Reference answer</h2>
            <Reading text={reference} />
          </section>
        )}
        {context.map((source, i) => (
          <Document key={i} source={source} index={i} />
        ))}
      </div>
    </aside>
  );
}

function Document({ source, index }: { source: Source; index: number }) {
  const { flow } = useChat();
  const id = `context/${index}`;
  const part = flow.parts.find((p) => p.id === id)!;
  const ref = useReveal<HTMLElement>(
    useFocus((f) => f.part === id),
    "start",
  );
  return (
    <section ref={ref} data-part={id} onClickCapture={() => flow.read(id)} className="px-4 py-4">
      <h2 className="mb-1.5 flex items-start gap-2 font-medium">
        <span className="num text-ink-3">{index + 1}</span>
        <span className="min-w-0 flex-1 text-pretty">
          {source.title || "Document without a title"}
        </span>
        {source.url && /^https?:/.test(source.url) && (
          <a
            href={source.url}
            target="_blank"
            rel="noreferrer noopener"
            aria-label="Open the original"
            title={source.url}
            className="mt-0.5 text-ink-3 hover:text-ink"
          >
            <ExternalLink className="size-3.5" aria-hidden />
          </a>
        )}
      </h2>
      <Reading text={source.text} target={id} />
      <Asks part={part} className="mt-3 rounded-md border p-1" />
    </section>
  );
}
