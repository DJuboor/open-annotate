/** Text that people wrote: instructions, comments and model output as Markdown, and values to copy. */
import { Check, Copy } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { cn } from "@/lib/cn";
import { Button } from "./button";
import { toastError } from "./feedback";

const PROSE = cn(
  "[overflow-wrap:anywhere] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
  "[&_h1]:mt-6 [&_h1]:mb-2 [&_h1]:font-semibold [&_h1]:text-[1.2em] [&_h2]:mt-5 [&_h2]:mb-2 [&_h2]:font-semibold [&_h2]:text-[1.1em] [&_h3]:mt-4 [&_h3]:mb-1.5 [&_h3]:font-semibold",
  "[&_li]:my-1 [&_ol]:my-3 [&_ol]:list-decimal [&_ol]:ps-6 [&_p]:my-3 [&_ul]:my-3 [&_ul]:list-disc [&_ul]:ps-5",
  // A line break that somebody typed is one, as in chats, and not a space.
  "[&_p]:whitespace-pre-line [&_p>br]:hidden",
  "[&_a]:text-accent-ink [&_a]:underline [&_a]:underline-offset-3 [&_strong]:font-semibold",
  "[&_blockquote]:my-3 [&_blockquote]:rounded-sm [&_blockquote]:bg-hover [&_blockquote]:px-3 [&_blockquote]:py-2 [&_blockquote]:text-ink-2 [&_blockquote>:first-child]:mt-0 [&_blockquote>:last-child]:mb-0",
  "[&_:not(pre)>code]:rounded-xs [&_:not(pre)>code]:bg-pressed [&_:not(pre)>code]:px-1 [&_:not(pre)>code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.88em]",
  "[&_pre]:my-3 [&_pre]:overflow-x-auto [&_pre]:rounded-sm [&_pre]:bg-hover [&_pre]:p-3.5 [&_pre]:leading-normal",
  "[&_table]:my-3 [&_table]:block [&_table]:overflow-x-auto [&_td]:border-b [&_td]:px-2.5 [&_td]:py-1.5 [&_th]:border-b [&_th]:px-2.5 [&_th]:py-1.5 [&_th]:text-left [&_th]:font-[600]",
  // Words in narrow columns stay whole. A table that is too wide then scrolls by itself.
  "[&_:is(td,th)]:[overflow-wrap:break-word]",
  "[&_hr]:my-5",
  // Pictures that follow each other in one paragraph stand side by side.
  "[&_*+p:has(>[data-picture])]:mt-5 [&_p:has(>[data-picture]~[data-picture])]:grid [&_p:has(>[data-picture]~[data-picture])]:grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] [&_p:has(>[data-picture]~[data-picture])]:gap-4",
  // Arabic and Hebrew are read from the right, also between other paragraphs.
  "[&_:is(p,li,h1,h2,h3,td,th)]:[unicode-bidi:plaintext]",
  // A formula that is wider than the text scrolls by itself, and never the page.
  "[&_.katex-display]:my-3 [&_.katex-display]:overflow-x-auto [&_.katex-display]:overflow-y-hidden [&_.katex-display]:py-1 [&_.katex]:text-[1.1em]",
);

const load = () => import("./Rendered");
const Rendered = lazy(load);
/** Gets Markdown and formulas ready before the first text is there, for pages that are about texts. */
export const loadMarkdown = (): void => {
  void load();
  void import("./Formula");
};

/** Markdown and formulas without raw HTML, so text from anybody is safe to show. */
export function Markdown({
  children,
  className,
  onDrawn,
}: {
  children: string;
  className?: string;
  /**
   * For text in which words are marked. Every piece of it is then an element with its place, see
   * places.ts. Called when they are there, and again when a formula got its final size.
   */
  onDrawn?: () => void;
}) {
  return (
    <div className={cn(PROSE, className)}>
      <Suspense fallback={<div className="whitespace-pre-wrap">{children}</div>}>
        <Rendered onDrawn={onDrawn}>{children}</Rendered>
      </Suspense>
    </div>
  );
}

/** Copies text, also on servers without HTTPS, where browsers offer no clipboard API. */
export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard) return navigator.clipboard.writeText(text);
  const area = document.createElement("textarea");
  area.value = text;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  const copied = document.execCommand("copy");
  area.remove();
  if (!copied) throw new Error("Your browser does not allow copying. Select the text instead");
}

export function CopyButton({
  text,
  label = "Copy",
  size = "sm",
  onCopied,
}: {
  text: string;
  label?: string;
  size?: "xs" | "sm" | "md";
  onCopied?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      size={size}
      icon={copied ? Check : Copy}
      onClick={() =>
        copyText(text).then(() => {
          setCopied(true);
          onCopied?.();
          setTimeout(() => setCopied(false), 1500);
        }, toastError)
      }
    >
      {copied ? "Copied" : label}
    </Button>
  );
}

/** A secret or link that is shown once, ready to copy. */
export function CopyField({
  value,
  label,
  onCopied,
}: {
  value: string;
  label?: string;
  onCopied?: () => void;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2 rounded-[13px] bg-pressed py-1.5 pr-1.5 pl-4">
      <code className="min-w-0 flex-1 select-all truncate font-mono text-small">{value}</code>
      <CopyButton text={value} label={label} onCopied={onCopied} />
    </div>
  );
}

/** Code or JSON as it is, with a button to copy it. Where it always shows, it covers no code. */
export function Code({ children, className }: { children: string; className?: string }) {
  return (
    <div className={cn("group relative", className)}>
      <pre
        // biome-ignore lint/a11y/noNoninteractiveTabindex: Safari scrolls with the keyboard only what has the focus
        tabIndex={0}
        className="overflow-x-auto rounded-md bg-hover p-4 font-mono text-caption leading-relaxed pointer-coarse:pt-13"
      >
        <code>{children}</code>
      </pre>
      <div className="absolute top-2 right-2 rounded-sm bg-raised opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100">
        <CopyButton text={children} size="xs" />
      </div>
    </div>
  );
}
