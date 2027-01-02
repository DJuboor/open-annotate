import { ChevronDown, ChevronLeft, ChevronUp } from "lucide-react";
import { Tabs as RadixTabs } from "radix-ui";
import {
  type ComponentProps,
  createContext,
  type ReactNode,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Link, NavLink, useLocation } from "react-router";
import { cn } from "@/lib/cn";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, IconButton } from "./button";
import { Info } from "./info";

/** True below a bar that says already where somebody is, as in a project. Pages repeat no title. */
export const NamedAbove = createContext(false);

/** The entry of the history that the browser itself loaded, and tells about. */
const loaded: string = window.history.state?.key ?? "default";

/**
 * The h1 of a page. The focus goes there when the page opens, so that a screen reader says it and
 * Tab goes on from there. A field that took the caret keeps it.
 */
export function Heading({ className, ...props }: ComponentProps<"h1">) {
  const { pathname, key } = useLocation();
  const heading = useRef<HTMLHeadingElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another address is another page
  useEffect(() => {
    const taken = document.activeElement?.closest("input, textarea, [role=dialog]");
    if (key !== loaded && !taken) heading.current?.focus({ preventScroll: true });
  }, [pathname]);
  return <h1 ref={heading} tabIndex={-1} className={cn("outline-none", className)} {...props} />;
}

/** The frame of every page that is not an editor: title, what you can do, content. */
export function Page({
  title,
  about,
  description,
  back,
  actions,
  tabs,
  children,
  width = "wide",
}: {
  title: ReactNode;
  /** Explains the title to whoever points at the sign after it. */
  about?: ReactNode;
  /** What somebody wrote about it, or how things stand. Everybody sees it. */
  description?: ReactNode;
  back?: { to: string; label: string };
  actions?: ReactNode;
  tabs?: ReactNode;
  children: ReactNode;
  /**
   * full fills the window, for tables that scroll by themselves; fluid is as wide as the window
   * and scrolls as a whole; text is for forms.
   */
  width?: "full" | "fluid" | "wide" | "text";
}) {
  useTitle(typeof title === "string" ? title : undefined);
  const frame = cn(
    "mx-auto w-full px-4 sm:px-8 lg:px-10 print:max-w-none print:px-0",
    width === "wide" && "max-w-[max(84rem,66vw)]",
    width === "text" && "max-w-4xl",
  );
  const named = use(NamedAbove);
  return (
    <div className={cn("flex min-h-full flex-col", width === "full" && "h-full")}>
      {named ? (
        <header
          className={cn(frame, "flex flex-wrap items-center gap-x-4 gap-y-3 pt-2 pb-5 sm:pt-3")}
        >
          <Heading className="sr-only">{title}</Heading>
          <div className="min-w-0 flex-1 max-sm:basis-full">
            {tabs}
            {description && <OneLine className={cn(!!tabs && "mt-3")}>{description}</OneLine>}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </header>
      ) : (
        <header className={cn(frame, "pt-5 sm:pt-8", tabs ? "pb-0" : "pb-5")}>
          {back && (
            <Link
              to={back.to}
              viewTransition
              className="-ml-1.5 mb-1.5 inline-flex h-8 items-center gap-1 rounded-sm pr-2 pl-1 font-[540] text-ink-3 text-small transition-colors hover:text-ink pointer-coarse:h-11"
            >
              <ChevronLeft className="size-4" aria-hidden />
              {back.label}
            </Link>
          )}
          <div className="flex min-h-9.5 flex-wrap items-center gap-x-4 gap-y-3">
            <div className="flex min-w-0 flex-1 items-center gap-1.5 max-sm:flex-auto">
              <Heading className="min-w-0 truncate font-[640] text-title max-sm:whitespace-normal max-sm:text-[1.625rem] max-sm:text-balance">
                {title}
              </Heading>
              <Info>{about}</Info>
            </div>
            {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
          </div>
          {description && (
            <p className="mt-1.5 max-w-[66ch] text-pretty text-body text-ink-2 max-sm:mt-3">
              {description}
            </p>
          )}
          {tabs && <div className="mt-4">{tabs}</div>}
        </header>
      )}
      <div
        className={cn(
          frame,
          "pb-16",
          tabs && !named && "pt-6",
          width === "full" && "flex min-h-0 flex-1 flex-col pb-0",
        )}
      >
        {children}
      </div>
    </div>
  );
}

/** The first line of a description. The rest opens with a click, so the page itself comes first. */
function OneLine({ children, className }: { children: ReactNode; className?: string }) {
  const text = useRef<HTMLParagraphElement>(null);
  const [isOpen, setOpen] = useState(false);
  const [isCut, setCut] = useState(false);
  useLayoutEffect(() => {
    const line = text.current;
    if (!line || isOpen) return;
    const watch = new ResizeObserver(() => setCut(line.scrollWidth > line.clientWidth));
    watch.observe(line);
    return () => watch.disconnect();
  }, [isOpen]);
  return (
    <div className={cn("flex text-body text-ink-2", !isOpen && "items-center gap-1", className)}>
      <p ref={text} className={cn("min-w-0", isOpen ? "max-w-[66ch] text-pretty" : "truncate")}>
        {children}
      </p>
      {isCut && (
        <IconButton
          icon={isOpen ? ChevronUp : ChevronDown}
          label={isOpen ? "Show less" : "Show all of it"}
          size="xs"
          onClick={() => setOpen(!isOpen)}
        />
      )}
    </div>
  );
}

export function useTitle(title: string | undefined): void {
  useEffect(() => {
    document.title = title ? `${title} · OpenAnnotate` : "OpenAnnotate";
  }, [title]);
}

/** A part of a page with its own heading. */
export function Section({
  title,
  about,
  note,
  actions,
  children,
  className,
}: {
  title?: ReactNode;
  /** Explains the title to whoever points at the sign after it. */
  about?: ReactNode;
  /** How things stand. Everybody sees it. */
  note?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("mt-12 first:mt-0 print:break-inside-avoid", className)}>
      {(title || actions) && (
        <div
          className={cn(
            "mb-4 flex min-h-8 flex-wrap gap-x-4 gap-y-2",
            note ? "items-end" : "items-center",
          )}
        >
          <div
            className={cn(
              "flex-1",
              actions ? (note ? "min-w-[min(100%,16rem)]" : "min-w-32") : "min-w-0",
            )}
          >
            <div className="flex items-center gap-1.5">
              <h2 className="font-[620] text-heading">{title}</h2>
              <Info>{about}</Info>
            </div>
            {note && <p className="mt-0.5 max-w-[66ch] text-body text-ink-2">{note}</p>}
          </div>
          {actions && <div className="flex items-center gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

/** A surface that groups rows of settings or a small table. Never put one inside another. */
export function Panel({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "divide-y divide-line overflow-hidden rounded-md bg-surface shadow-card",
        className,
      )}
    >
      {children}
    </div>
  );
}

/** One setting: what it is on the left, its control on the right. */
export function Setting({
  title,
  about,
  note,
  children,
}: {
  title: ReactNode;
  /** Explains the title to whoever points at the sign after it. */
  about?: ReactNode;
  /** How things stand, such as an address or when it was used. Everybody sees it. */
  note?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-8 gap-y-3 px-4 py-3.5 sm:px-5">
      <div className="min-w-44 flex-1">
        <p className="flex items-center gap-1.5 font-[560] text-body">
          {title}
          <Info>{about}</Info>
        </p>
        {note && <p className="mt-0.5 max-w-[62ch] text-ink-3 text-small">{note}</p>}
      </div>
      <div className="flex min-w-0 items-center gap-2">{children}</div>
    </div>
  );
}

const TAB = cn(
  "relative z-1 inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[11px] px-3.5 pointer-coarse:h-11",
  "font-[560] text-ink-3 text-small transition-colors hover:text-ink",
);
const TABS = "scroll-x relative flex gap-0.5";

/** The light patch behind the open tab. It glides to the next one, so the eye can follow. */
function Patch({ open }: { open: string }) {
  const patch = useRef<HTMLSpanElement>(null);
  const [at, setAt] = useState<{ left: number; width: number } | null>(null);
  const [glides, setGlides] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another open tab is in another place
  useLayoutEffect(() => {
    const bar = patch.current?.parentElement;
    if (!bar) return;
    const measure = () => {
      const tab = bar.querySelector<HTMLElement>("[aria-current=page], [aria-selected=true]");
      const next = tab && { left: tab.offsetLeft, width: tab.offsetWidth };
      setAt((old) => (old?.left === next?.left && old?.width === next?.width ? old : next));
    };
    measure();
    const watch = new ResizeObserver(measure);
    for (const tab of bar.querySelectorAll("a, button")) watch.observe(tab);
    return () => watch.disconnect();
  }, [open]);
  useEffect(() => setGlides(at !== null), [at]); // it appears in its place and glides from then on
  return (
    <span
      ref={patch}
      aria-hidden
      hidden={!at}
      className={cn(
        "absolute inset-y-0 left-0 rounded-[11px] bg-pressed",
        glides && "transition-[transform,width] duration-300",
      )}
      style={at ? { width: at.width, transform: `translateX(${at.left}px)` } : undefined}
    />
  );
}

/**
 * Says that a form has something to save, in view however long the form is. Put it at the end of
 * the form: Save submits it, and so does the shortcut.
 */
export function SaveBar({
  show,
  saving,
  disabled,
  error,
  onDiscard,
  action = "Save",
  children = "Not saved yet",
}: {
  show: boolean;
  saving?: boolean;
  disabled?: boolean;
  /** What is wrong and is not said at a field. */
  error?: string | null;
  onDiscard: () => void;
  action?: string;
  children?: ReactNode;
}) {
  const save = useRef<HTMLButtonElement>(null);
  const run = () => save.current?.click();
  useShortcuts([{ keys: "mod+s", label: action, group: "Form", inFields: true, run }], show);
  if (!show) return null;
  return (
    <div className="pointer-events-none sticky bottom-5 z-20 mt-8 flex max-md:bottom-2">
      <div
        data-selection // messages keep clear of it
        className="pointer-events-auto flex max-w-full animate-rise items-center gap-2 rounded-md bg-raised py-2 pr-2 pl-4.5 shadow-dialog max-md:w-full"
      >
        <p
          role={error ? "alert" : undefined}
          className="mr-4 min-w-0 flex-1 text-small max-sm:mr-1"
        >
          {error ? <span className="text-bad">{error}</span> : children}
        </p>
        <Button variant="ghost" onClick={onDiscard}>
          Discard
        </Button>
        <Button ref={save} type="submit" variant="primary" loading={saving} disabled={disabled}>
          {action}
        </Button>
      </div>
    </div>
  );
}

/** Tabs that are pages with their own address. */
export function LinkTabs({
  tabs,
  className,
  "aria-label": label,
}: {
  tabs: ({ to: string; label: ReactNode; end?: boolean } | null | false)[];
  className?: string;
  "aria-label"?: string;
}) {
  const nav = useRef<HTMLElement>(null);
  const { pathname } = useLocation();
  // biome-ignore lint/correctness/useExhaustiveDependencies: another address is another open tab
  useEffect(() => {
    const open = nav.current?.querySelector<HTMLElement>("[aria-current=page]");
    if (nav.current && open) nav.current.scrollLeft = open.offsetLeft - 40;
  }, [pathname]);
  return (
    <nav ref={nav} aria-label={label} className={cn(TABS, className)}>
      <Patch open={pathname} />
      {tabs.map(
        (tab) =>
          tab && (
            <NavLink
              key={tab.to}
              to={tab.to}
              end={tab.end}
              viewTransition
              className={({ isActive }) => cn(TAB, isActive && "text-ink")}
            >
              {tab.label}
            </NavLink>
          ),
      )}
    </nav>
  );
}

/** Tabs that switch what a part of the page shows. */
export function Tabs<T extends string>({
  value,
  onChange,
  tabs,
  className,
}: {
  value: T;
  onChange: (value: T) => void;
  tabs: { value: T; label: ReactNode; content?: ReactNode }[];
  className?: string;
}) {
  return (
    <RadixTabs.Root value={value} onValueChange={(v) => onChange(v as T)} className={className}>
      <RadixTabs.List className={TABS}>
        <Patch open={value} />
        {tabs.map((tab) => (
          <RadixTabs.Trigger
            key={tab.value}
            value={tab.value}
            className={cn(TAB, "data-[state=active]:text-ink")}
          >
            {tab.label}
          </RadixTabs.Trigger>
        ))}
      </RadixTabs.List>
      {tabs.map((tab) => (
        <RadixTabs.Content key={tab.value} value={tab.value} className="pt-5 outline-none">
          {tab.content}
        </RadixTabs.Content>
      ))}
    </RadixTabs.Root>
  );
}
