/**
 * What the pages before the app share: one question at a time, large, with nothing around it but
 * the wall of labeled photos on a wide screen, and how a form says what is wrong.
 */
import { ArrowLeft, Eye, EyeOff } from "lucide-react";
import { type ComponentProps, type ReactNode, useId, useState } from "react";
import { ApiError } from "@/api/client";
import { cn } from "@/lib/cn";
import { useMedia } from "@/lib/media";
import { Button, IconButton, Input, Logo, messageOf, Notice, useTitle } from "@/ui";
import { Backdrop } from "./Backdrop";

export function AuthPage({
  title,
  description,
  onBack,
  step,
  children,
}: {
  title: string;
  description?: ReactNode;
  /** To the question before. */
  onBack?: () => void;
  /** Which question of how many this is, when there are several. */
  step?: [now: number, all: number];
  children?: ReactNode;
}) {
  useTitle(title);
  const isWide = useMedia("(min-width: 1024px)");
  return (
    <div className="min-h-dvh bg-ground lg:grid lg:grid-cols-[minmax(27rem,5fr)_6fr]">
      <main className="flex min-h-dvh flex-col px-6 pt-6 pb-8 sm:px-10 lg:pt-8">
        <p className="flex items-center gap-2.5 font-[620] text-body">
          <Logo className="size-6" /> OpenAnnotate
        </p>
        <div className="mx-auto w-full max-w-104 pt-[clamp(1.5rem,24dvh-6rem,14rem)] pb-10">
          <div className="flex h-11 items-center gap-1">
            {onBack && (
              <IconButton icon={ArrowLeft} label="Back" className="-ml-2.5" onClick={onBack} />
            )}
            {step && <Steps now={step[0]} all={step[1]} />}
          </div>
          <div key={title} className="animate-rise">
            <h1 className="font-[640] text-title [overflow-wrap:anywhere] sm:text-display">
              {title}
            </h1>
            {description && (
              <div className="mt-3 text-pretty text-ink-2 text-reading [overflow-wrap:anywhere]">
                {description}
              </div>
            )}
            <div className="mt-8">{children}</div>
          </div>
        </div>
      </main>
      {isWide && (
        <div className="sticky top-0 h-dvh py-2.5 pr-2.5">
          <Backdrop className="h-full rounded-lg" />
        </div>
      )}
    </div>
  );
}

function Steps({ now, all }: { now: number; all: number }) {
  return (
    <p className="flex items-center gap-1.5">
      <span className="sr-only">
        Question {now} of {all}
      </span>
      {Array.from({ length: all }, (_, i) => (
        <span
          key={i}
          aria-hidden
          className={cn(
            "h-1.5 rounded-full transition-[width,background-color] duration-300",
            i + 1 === now ? "w-6 bg-accent" : "w-1.5",
            i + 1 < now && "bg-accent",
            i + 1 > now && "bg-line-2",
          )}
        />
      ))}
    </p>
  );
}

/** The field below a large question. Passwords can be shown, because they are typed once. */
export function Answer({
  label,
  hint,
  error,
  type,
  className,
  ...props
}: Omit<ComponentProps<typeof Input>, "size"> & {
  /** What the field is called, for screen readers: the question stands above it. */
  label: string;
  hint?: ReactNode;
  error?: string | null;
}) {
  const id = useId();
  const [shown, setShown] = useState(false);
  const isSecret = type === "password";
  const note = error || hint;
  return (
    <div>
      <div className="relative">
        <Input
          size="lg"
          aria-label={label}
          aria-invalid={!!error || undefined}
          aria-describedby={note ? id : undefined}
          type={isSecret && shown ? "text" : type}
          className={cn("bg-surface", isSecret && "pr-14", className)}
          {...props}
        />
        {isSecret && (
          <IconButton
            icon={shown ? EyeOff : Eye}
            label={shown ? "Hide what you type" : "Show what you type"}
            tabIndex={props.tabIndex}
            className="absolute top-1/2 right-2.5 -translate-y-1/2"
            onClick={() => setShown(!shown)}
          />
        )}
      </div>
      {note && (
        <p
          id={id}
          role={error ? "alert" : undefined}
          className={cn("mt-2 text-body", error ? "text-bad" : "text-ink-3")}
        >
          {note}
        </p>
      )}
    </div>
  );
}

/** The button that goes on. */
export const Go = (props: ComponentProps<typeof Button>) => (
  <Button type="submit" variant="primary" size="lg" className="w-full" {...props} />
);

/** What is wrong with one field, when the server refused a form. */
export const fieldError = (error: unknown, path: string): string | undefined =>
  error instanceof ApiError ? error.field(path) : undefined;

/** What is wrong with the whole form. Problems of single fields show next to them. */
export function FormError({ error }: { error: unknown }) {
  if (!error || (error instanceof ApiError && error.fields.length > 0)) return null;
  return <Notice tone="bad">{messageOf(error)}</Notice>;
}

/** Whether something can be an address, before the server is asked. */
export const isEmail = (text: string): boolean => /^\S+@\S+\.\S+$/.test(text.trim());
export const NO_EMAIL = "Enter an email address, such as name@example.com";
