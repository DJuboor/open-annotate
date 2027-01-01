/** Markdown and the formulas in it. Loaded when the first text needs it, see Markdown in text.tsx. */
import type { Element, ElementContent } from "hast";
import { ArrowUpRight, CircleCheck, CircleX } from "lucide-react";
import { Dialog as RadixDialog } from "radix-ui";
import { lazy, type ReactNode, Suspense, useLayoutEffect, useMemo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "@/lib/cn";
import { formulaIn, takeFormulas } from "./formulas";
import { type Place, placing } from "./places";
import { CopyButton } from "./text";

const Formula = lazy(() => import("./Formula"));

/** Every piece of text on the page that some Markdown makes, in the order of the page. */
export function placesIn(source: string): Place[] {
  const { text, formulas } = takeFormulas(source);
  const places: Place[] = [];
  const rehypePlugins = [placing(text, formulas, places)];
  ReactMarkdown({ children: text, remarkPlugins: [remarkGfm], rehypePlugins });
  return places;
}

export default function Rendered({
  children,
  onDrawn,
}: {
  children: string;
  onDrawn?: () => void;
}) {
  const { text, formulas } = useMemo(() => takeFormulas(children), [children]);
  useLayoutEffect(() => onDrawn?.(), [onDrawn]);
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      rehypePlugins={[placing(text, formulas, onDrawn && [])]}
      components={{
        a: ({ node: _, children, ...props }) =>
          onDrawn ? (
            // Its words are marked like all others, so an arrow behind them opens it.
            <>
              <span className="pr-[1.05em] text-accent-ink underline decoration-accent-ink/40 underline-offset-3">
                {children}
              </span>
              {/* Without a width of its own, it stays on the line of the last word. */}
              <a
                href={props.href}
                target="_blank"
                rel="noreferrer noopener"
                aria-label="Open the link"
                title={props.href}
                className="relative inline-block w-0 text-ink-3! no-underline! hover:text-ink!"
              >
                <ArrowUpRight
                  aria-hidden
                  className="absolute right-0.5 bottom-[-0.12em] size-[0.9em] rounded-xs hover:bg-hover"
                />
                <span className="absolute right-0 bottom-[-0.4em] size-[1.3em] pointer-coarse:size-9 pointer-coarse:-right-2 pointer-coarse:-bottom-2.5" />
              </a>
            </>
          ) : (
            <a target="_blank" rel="noreferrer noopener" {...props}>
              {children}
            </a>
          ),
        img: ({ src, alt }) => <Shown src={src} alt={alt} />,
        // The dots and numbers of an Arabic list stand at its right.
        ul: ({ node: _, ...props }) => <ul dir="auto" {...props} />,
        ol: ({ node: _, ...props }) => <ol dir="auto" {...props} />,
        pre: CodeBlock,
        code: ({ node: _, ...props }) => {
          const formula = formulaIn(props.children, formulas);
          if (!formula) return <code {...props} />;
          return (
            <Suspense fallback={formula.source}>
              <Formula {...formula} onDrawn={onDrawn} />
            </Suspense>
          );
        },
      }}
    >
      {text}
    </ReactMarkdown>
  );
}

/** A picture with what it shows below it. A click opens it as large as the window. */
function Shown({ src, alt = "" }: { src?: string; alt?: string }) {
  // Examples say first whether they are right or wrong, and that is seen before it is read.
  const verdict = /^(right|wrong)\b/i.exec(alt)?.[0].toLowerCase();
  const Icon = verdict === "right" ? CircleCheck : CircleX;
  const words = alt && (
    <span className="mt-2 flex items-start gap-1.5 text-ink-2 text-small leading-5">
      {verdict && (
        <Icon
          aria-hidden
          className={cn("mt-0.5 size-4 shrink-0", verdict === "right" ? "text-good" : "text-bad")}
        />
      )}
      {alt}
    </span>
  );
  return (
    <RadixDialog.Root>
      <span data-picture="" className="block">
        <RadixDialog.Trigger asChild>
          <button
            type="button"
            aria-label={alt ? `Show it larger: ${alt}` : "Show the picture larger"}
            className="block max-w-full cursor-zoom-in! overflow-hidden rounded-md bg-stage"
          >
            <img src={src} alt="" loading="lazy" className="max-h-112" />
          </button>
        </RadixDialog.Trigger>
        {words}
      </span>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="fixed inset-0 z-50 animate-fade bg-black/80" />
        <RadixDialog.Content
          aria-describedby={undefined}
          className="fixed inset-0 z-50 animate-fade p-4 outline-none sm:p-8"
        >
          <RadixDialog.Title className="sr-only">{alt || "Picture"}</RadixDialog.Title>
          <RadixDialog.Close
            aria-label="Close"
            className="grid size-full cursor-zoom-out! place-items-center"
          >
            <img src={src} alt={alt} className="max-h-full max-w-full rounded-md object-contain" />
          </RadixDialog.Close>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}

const textOf = (node: ElementContent): string =>
  "value" in node ? node.value : node.children.map(textOf).join("");

/** A block of code inside Markdown, with a button to copy it. */
function CodeBlock({ node, children }: { node?: Element; children?: ReactNode }) {
  return (
    <div className="group/code relative my-3">
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: Safari scrolls with the keyboard only what has the focus */}
      <pre tabIndex={0} className="my-0! pointer-coarse:pt-12!">
        {children}
      </pre>
      <div className="absolute top-1.5 right-1.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover/code:opacity-100 pointer-coarse:opacity-100">
        <CopyButton text={node ? textOf(node) : ""} size="xs" />
      </div>
    </div>
  );
}
