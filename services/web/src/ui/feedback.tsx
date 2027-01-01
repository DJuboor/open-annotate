/** Waiting, nothing here, something went wrong, and it worked. */
import {
  CircleAlert,
  Eye,
  Info,
  LoaderCircle,
  Lock,
  type LucideIcon,
  TriangleAlert,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { create } from "zustand";
import { ApiError } from "@/api/client";
import { cn } from "@/lib/cn";
import { Button, TextButton } from "./button";

export function Spinner({ className }: { className?: string }) {
  return <LoaderCircle aria-hidden className={cn("size-4 animate-spin", className)} />;
}

/** A gray stand-in with the size of what is loading. */
export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cn("h-4 animate-pulse rounded-sm bg-pressed", className)} />;
}

/** Shows its children only when loading takes long enough to notice, so fast pages never flicker. */
export function Waiting({ children, after = 200 }: { children: ReactNode; after?: number }) {
  const [show, setShow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShow(true), after);
    return () => clearTimeout(timer);
  }, [after]);
  return (
    <div role="status" aria-label="Loading" className="contents">
      {show && children}
    </div>
  );
}

/** What this place is for and how to fill it. */
export function Empty({
  icon: Icon,
  title,
  children,
  action,
  className,
}: {
  icon?: LucideIcon;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "mx-auto flex max-w-md animate-fade flex-col items-center px-6 py-16 text-center",
        className,
      )}
    >
      {Icon && (
        <span className="mb-5 grid size-16 place-items-center rounded-lg bg-accent-soft text-accent-ink">
          <Icon aria-hidden className="size-7" />
        </span>
      )}
      <h2 className="font-[640] text-[1.25rem] leading-7 tracking-[-0.016em]">{title}</h2>
      {children && <div className="mt-2 text-pretty text-body text-ink-2">{children}</div>}
      {action && <div className="mt-6 flex flex-wrap justify-center gap-2">{action}</div>}
    </div>
  );
}

const NOTICES = {
  info: { icon: Info, look: "bg-hover text-ink-2", sign: "text-ink-3" },
  warn: { icon: TriangleAlert, look: "bg-warn-soft text-ink", sign: "text-warn" },
  bad: { icon: CircleAlert, look: "bg-bad-soft text-ink", sign: "text-bad" },
  need: { icon: Eye, look: "bg-need-soft text-ink", sign: "text-need-ink" },
};

/** Something people should know, in the place where it matters. */
export function Notice({
  tone = "info",
  title,
  children,
  action,
  className,
}: {
  tone?: keyof typeof NOTICES;
  title?: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  const { icon: Icon, look, sign } = NOTICES[tone];
  return (
    <div
      role={tone === "bad" ? "alert" : undefined}
      className={cn(
        "flex items-start gap-3 rounded-md px-4 py-3 text-small",
        action && "max-sm:flex-wrap",
        look,
        className,
      )}
    >
      <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", sign)} />
      <div className={cn("min-w-0 flex-1", action && "max-sm:basis-4/5")}>
        {title && <p className="font-[580] text-ink">{title}</p>}
        {children && <div className="[overflow-wrap:anywhere]">{children}</div>}
      </div>
      {action}
    </div>
  );
}

/** The message of any error, in words for people. */
export function messageOf(error: unknown): string {
  if (error instanceof ApiError || error instanceof Error) return error.message;
  return "Something went wrong";
}

/** In place of what could not be loaded, with a way to try again. */
export function LoadError({
  error,
  retry,
  leave,
  className,
}: {
  error: unknown;
  retry?: () => void;
  /** A button that leads away, on pages without a menu. */
  leave?: ReactNode;
  className?: string;
}) {
  // A cut or mistyped address asks for something with an id that nothing can have.
  const missing =
    error instanceof ApiError &&
    (error.status === 404 || error.fields.some((f) => f.path.endsWith("_id")));
  if (error instanceof ApiError && error.code === "forbidden") {
    return (
      <Empty
        icon={Lock}
        title="Your role does not let you see this"
        className={className}
        action={leave}
      >
        Ask somebody who manages your organization to change it.
      </Empty>
    );
  }
  // Nothing went wrong then. It only cannot be done as things are, and the message says why.
  const isRefused = error instanceof ApiError && error.status === 409;
  return (
    <Empty
      icon={CircleAlert}
      title={
        missing
          ? "This does not exist, or you cannot see it"
          : isRefused
            ? messageOf(error)
            : "This could not be loaded"
      }
      className={className}
      action={
        (leave || (!missing && retry)) && (
          <>
            {leave}
            {!missing && retry && <Button onClick={retry}>Try again</Button>}
          </>
        )
      }
    >
      {missing
        ? "It may have been deleted, or you may need to be added to it."
        : !isRefused && messageOf(error)}
    </Empty>
  );
}

// --- Messages that come and go ----------------------------------------------------------------

export interface ToastAction {
  label: string;
  run: () => void;
}
interface Toast {
  id: number;
  tone: "neutral" | "bad";
  text: ReactNode;
  actions: ToastAction[];
}
const useToasts = create<{ toasts: Toast[] }>()(() => ({ toasts: [] }));
let last = 0;

function dismiss(id: number): void {
  useToasts.setState(({ toasts }) => ({ toasts: toasts.filter((t) => t.id !== id) }));
}

/** Says that something happened: `toast("Saved")`, `toast("Submitted", { label: "Undo", run })`. */
export function toast(
  text: ReactNode,
  action?: ToastAction | ToastAction[],
  tone: Toast["tone"] = "neutral",
): () => void {
  const id = ++last;
  const actions = [action ?? []].flat();
  // The same words again take the place of the old ones, such as while the server is away.
  useToasts.setState(({ toasts }) => ({
    toasts: [...toasts.filter((t) => t.text !== text).slice(-2), { id, tone, text, actions }],
  }));
  setTimeout(() => dismiss(id), tone === "bad" ? 9000 : actions.length ? 7000 : 3500);
  return () => dismiss(id);
}

/** Says what went wrong. Pass it as onError of a mutation. */
export const toastError = (error: unknown): void => {
  toast(messageOf(error), undefined, "bad");
};

const useAnnounced = create<{ text: string; n: number }>()(() => ({ text: "", n: 0 }));

/** Has a screen reader say what stands somewhere on the page already, without a message on top. */
export const announce = (text: string): void =>
  useAnnounced.setState(({ n }) => ({ text, n: n + 1 }));

export function ToastHost() {
  const toasts = useToasts((s) => s.toasts);
  const { text, n } = useAnnounced();
  return (
    <>
      <div aria-live="polite" className="sr-only">
        {text && <p key={n}>{text}</p>}
      </div>
      <section
        aria-label="Notifications"
        aria-live="polite"
        // On a phone what comes next is at the lower edge, so they come from above, below the bar.
        className="-translate-x-1/2 pointer-events-none fixed left-1/2 z-60 flex w-max max-w-[min(32rem,calc(100vw-2rem))] flex-col items-center gap-2 max-md:top-[calc(4.25rem+env(safe-area-inset-top))] max-md:in-[body:has([data-tall-bar])]:top-[calc(7rem+env(safe-area-inset-top))] md:bottom-6 md:in-[body:has([data-hint])]:bottom-16 md:in-[body:has([data-selection])]:bottom-24 md:in-[body:has([data-answers])]:bottom-20! md:in-[body:has([data-composer])]:bottom-32! print:hidden"
      >
        {toasts.map((t) => (
          <div
            key={t.id}
            role={t.tone === "bad" ? "alert" : "status"}
            className={cn(
              "pointer-events-auto flex min-h-11 animate-rise items-center gap-3 rounded-[14px] py-2.5 pr-3 pl-4 font-[520] text-small shadow-dialog",
              t.tone === "bad" ? "bg-bad-fill text-white" : "bg-ink text-canvas",
            )}
          >
            <div
              className={cn(
                "flex items-center gap-x-3 gap-y-2",
                t.actions.length > 1 && "min-w-0 flex-wrap",
              )}
            >
              <span className="[overflow-wrap:anywhere]">{t.text}</span>
              {t.actions.map((action) => (
                <TextButton
                  key={action.label}
                  className="max-w-full shrink-0 truncate rounded-[8px] bg-canvas/14 px-2.5 py-1 font-[620] text-current hover:bg-canvas/22 hover:no-underline"
                  onClick={() => {
                    dismiss(t.id);
                    action.run();
                  }}
                >
                  {action.label}
                </TextButton>
              ))}
            </div>
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => dismiss(t.id)}
              className="grid size-7 place-items-center rounded-[8px] opacity-60 hover:opacity-100"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          </div>
        ))}
      </section>
    </>
  );
}
