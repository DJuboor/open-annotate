/** Markdown and the formulas in it. Loaded when the first text needs it, see Markdown in text.tsx. */
import { CircleCheck, CircleX } from "lucide-react";
import { Dialog as RadixDialog } from "radix-ui";
import { Children, isValidElement, lazy, type ReactNode, Suspense, useMemo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "@/lib/cn";
import { formulaIn, takeFormulas } from "./formulas";
import { CopyButton } from "./text";

const Formula = lazy(() => import("./Formula"));

export default function Rendered({ children }: { children: string }) {
  const { text, formulas } = useMemo(() => takeFormulas(children), [children]);
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        a: ({ node: _, ...props }) => <a target="_blank" rel="noreferrer noopener" {...props} />,
        img: ({ src, alt }) => <Shown src={src} alt={alt} />,
        // The dots and numbers of an Arabic list stand at its right.
        ul: ({ node: _, ...props }) => <ul dir="auto" {...props} />,
        ol: ({ node: _, ...props }) => <ol dir="auto" {...props} />,
        // Line breaks count in a paragraph, but not the one that ends the line of a formula.
        p: ({ node: _, children, ...props }) => (
          <p {...props}>
            {Children.toArray(children).map((child, i, all) => {
              if (typeof child !== "string") return child;
              const before = all.slice(0, i).findLast((c) => !isValidElement(c) || c.type !== "br");
              const isAfterFormula =
                isValidElement<{ children?: unknown }>(before) &&
                formulaIn(before.props.children, formulas)?.display;
              return isAfterFormula ? child.trimStart() : child;
            })}
          </p>
        ),
        pre: CodeBlock,
        code: ({ node: _, ...props }) => {
          const formula = formulaIn(props.children, formulas);
          if (!formula) return <code {...props} />;
          return (
            <Suspense fallback={formula.source}>
              <Formula {...formula} />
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

/** A block of code inside Markdown, with a button to copy it. */
function CodeBlock({ children }: { children?: ReactNode }) {
  const code = isValidElement<{ children?: unknown }>(children) ? children.props.children : "";
  return (
    <div className="group/code relative my-3">
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: Safari scrolls with the keyboard only what has the focus */}
      <pre tabIndex={0} className="my-0! pointer-coarse:pt-12!">
        {children}
      </pre>
      <div className="absolute top-1.5 right-1.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover/code:opacity-100 pointer-coarse:opacity-100">
        <CopyButton text={String(code ?? "")} size="xs" />
      </div>
    </div>
  );
}
