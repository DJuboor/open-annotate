/** What the sections of the settings share: their frame, rows that open, and how they save. */
import { Check, ChevronRight } from "lucide-react";
import { RadioGroup } from "radix-ui";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { cn } from "@/lib/cn";
import { DOCKED, useMedia } from "@/lib/media";
import { messageOf, Page, Spinner } from "@/ui";

/** One section, which begins with how things stand. On a phone it leads back to the list. */
export function SettingsPage({
  title,
  about,
  state,
  back,
  actions,
  children,
}: {
  title: string;
  /** What it is for, in a sentence, for who asks. */
  about?: ReactNode;
  /** How things stand, in a few words. */
  state?: ReactNode;
  /** From something inside of a section back to it. */
  back?: { to: string; label: string };
  actions?: ReactNode;
  children: ReactNode;
}) {
  const isPhone = useMedia(DOCKED);
  return (
    <Page
      title={title}
      about={about}
      description={state}
      back={back ?? (isPhone ? { to: "/settings", label: "Settings" } : undefined)}
      actions={actions}
    >
      {children}
    </Page>
  );
}

/** Rows below each other that lead somewhere. */
export function Rows({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <ul aria-label={label} className="-mx-3 divide-y divide-line">
      {children}
    </ul>
  );
}

export function Row({
  to,
  onOpen,
  picture,
  title,
  note,
  aside,
}: {
  to?: string;
  onOpen?: () => void;
  picture?: ReactNode;
  title: ReactNode;
  note?: ReactNode;
  /** At the right end. On a phone it moves below the note. */
  aside?: ReactNode;
}) {
  const opens = !!(to || onOpen);
  const inside = (
    <>
      {picture}
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-6 gap-y-1.5">
        <span className="min-w-0 flex-1 max-sm:basis-full">
          <span className="block font-[600] text-body [overflow-wrap:anywhere]">{title}</span>
          {note && <span className="mt-0.5 block text-pretty text-ink-3 text-small">{note}</span>}
        </span>
        {aside && <span className="flex shrink-0 items-center gap-3 text-small">{aside}</span>}
      </span>
      {opens && (
        <ChevronRight
          className="size-4 shrink-0 text-ink-4 transition-transform group-hover:translate-x-0.5"
          aria-hidden
        />
      )}
    </>
  );
  const look = cn(
    "group flex min-h-17 w-full items-center gap-4 rounded-sm px-3 py-3.5 text-left",
    opens && "transition-colors hover:bg-hover active:bg-pressed",
  );
  return (
    <li>
      {to ? (
        <Link to={to} viewTransition className={look}>
          {inside}
        </Link>
      ) : onOpen ? (
        <button type="button" onClick={onOpen} className={look}>
          {inside}
        </button>
      ) : (
        <div className={look}>{inside}</div>
      )}
    </li>
  );
}

/**
 * Text that is saved when somebody leaves the field or presses Enter. Escape brings back what was
 * there, and an empty field does as well.
 */
export function useSavedText(value: string, save: (text: string) => Promise<unknown>) {
  const [text, setText] = useState(value);
  const [state, setState] = useState<"saving" | "saved" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef({ text, value, save });
  latest.current = { text, value, save };
  const sent = useRef(value); // Enter saves, and leaving the field right after does not again
  useEffect(() => {
    sent.current = value;
    setText(value);
  }, [value]);
  // Leaving the page with a shortcut takes no focus away first.
  useEffect(
    () => () => {
      const { text, save } = latest.current;
      if (text.trim() && text.trim() !== sent.current) void save(text.trim()).catch(() => {});
    },
    [],
  );
  useEffect(() => {
    if (state !== "saved") return;
    const timer = setTimeout(() => setState(null), 2500);
    return () => clearTimeout(timer);
  }, [state]);

  async function commit() {
    const wanted = text.trim();
    if (!wanted) return setText(value);
    if (wanted === sent.current) return;
    sent.current = wanted;
    setState("saving");
    setError(null);
    try {
      await save(wanted);
      setState("saved");
    } catch (e) {
      sent.current = value;
      setState(null);
      setError(messageOf(e));
    }
  }
  return {
    text,
    state,
    error,
    field: {
      value: text,
      onChange: (e: { target: { value: string } }) => setText(e.target.value),
      onBlur: () => void commit(),
      onKeyDown: (e: { key: string }) => {
        if (e.key === "Enter") void commit();
        if (e.key === "Escape") {
          setText(value);
          setError(null);
        }
      },
    },
  };
}

export function SavedMark({ state }: { state: "saving" | "saved" | null }) {
  return (
    <span
      role="status"
      className="inline-flex h-5 items-center gap-1.5 pl-3 text-ink-3 text-small empty:pl-0"
    >
      {state === "saving" && <Spinner className="size-3.5" />}
      {state === "saved" && (
        <>
          <Check className="size-4 animate-fade text-good" aria-hidden />
          Saved
        </>
      )}
    </span>
  );
}

/** Something that cannot be taken back, apart from the rest: what goes, and what stays. */
export function Danger({
  title,
  children,
  action,
}: {
  title: string;
  children: ReactNode;
  action: ReactNode;
}) {
  return (
    <section className="mt-16 flex flex-wrap items-center gap-x-8 gap-y-4 border-t pt-6">
      <div className="min-w-60 flex-1">
        <h2 className="font-[600] text-body">{title}</h2>
        <div className="mt-1 max-w-[66ch] text-pretty text-ink-2 text-small">{children}</div>
      </div>
      {action}
    </section>
  );
}

/** One of a few things to choose, each with a line about it. */
export function Choices<T extends string>({
  label,
  value,
  onChange,
  options,
  className,
}: {
  label: string;
  value: T;
  onChange: (value: T) => void;
  options: { value: T; title: ReactNode; note?: ReactNode; disabled?: boolean }[];
  className?: string;
}) {
  return (
    <RadioGroup.Root
      aria-label={label}
      value={value}
      onValueChange={(v) => onChange(v as T)}
      className={cn("space-y-1.5", className)}
    >
      {options.map((o) => (
        <RadioGroup.Item
          key={o.value}
          value={o.value}
          disabled={o.disabled}
          className={cn(
            "flex min-h-12 w-full items-center gap-3 rounded-md bg-hover px-4 py-2.5 text-left transition-colors hover:bg-pressed",
            "disabled:pointer-events-none disabled:opacity-50 data-[state=checked]:bg-accent-soft",
          )}
        >
          <span
            aria-hidden
            className={cn(
              "grid size-4.5 shrink-0 place-items-center rounded-full border-2",
              o.value === value ? "border-accent" : "border-line-2",
            )}
          >
            <RadioGroup.Indicator className="size-2 animate-pop rounded-full bg-accent" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block font-[560] text-body">{o.title}</span>
            {o.note && <span className="block text-pretty text-ink-2 text-small">{o.note}</span>}
          </span>
        </RadioGroup.Item>
      ))}
    </RadioGroup.Root>
  );
}

/** What to do somewhere else, in order. */
export function Steps({ children, start }: { children: ReactNode; start?: number }) {
  return (
    <ol
      start={start}
      className="max-w-[72ch] list-decimal space-y-3 pl-5 text-body marker:text-ink-3"
    >
      {children}
    </ol>
  );
}

/** Instructions that are in the way once everything is set up. */
export function Guide({
  title,
  open,
  children,
}: {
  title: string;
  /** At first. */
  open: boolean;
  children: ReactNode;
}) {
  const [startsOpen] = useState(open);
  return (
    <details open={startsOpen} className="group">
      <summary className="inline-flex min-h-8 cursor-pointer list-none items-center gap-1 rounded-xs font-[540] text-ink-2 text-small hover:text-ink pointer-coarse:min-h-11">
        <ChevronRight className="size-4 transition-transform group-open:rotate-90" aria-hidden />
        {title}
      </summary>
      <div className="mt-3 space-y-5">{children}</div>
    </details>
  );
}
