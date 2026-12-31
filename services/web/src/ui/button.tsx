import { Download, type LucideIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { Link, type LinkProps } from "react-router";
import { cn } from "@/lib/cn";
import { Spinner } from "./feedback";
import { Tooltip } from "./overlay";

type Variant = "primary" | "secondary" | "ghost" | "danger" | "need";
type Size = "xs" | "sm" | "md" | "lg";

const VARIANTS: Record<Variant, string> = {
  // As pale as the others when disabled, but not see-through: on phones it floats above the page.
  primary:
    "bg-ink text-canvas hover:bg-ink/88 disabled:bg-[color-mix(in_srgb,var(--ink)_45%,var(--canvas))] disabled:opacity-100",
  secondary: "bg-pressed text-ink hover:bg-line-2",
  ghost: "text-ink-2 hover:bg-hover hover:text-ink",
  danger: "bg-bad-fill text-white hover:brightness-110",
  need: "bg-need text-on-need hover:brightness-108",
};

// Pages use md, toolbars and tables sm, editors xs, phones and the start of something lg. A finger
// needs more room than a pointer, so all of them grow on a touch screen, and what still is lower than
// 44 px takes touches a little above and below itself.
const SIZES: Record<Size, string> = {
  xs: "h-7 gap-1.5 rounded-[9px] px-2.5 text-small pointer-coarse:h-9 pointer-coarse:after:-inset-y-1 [&_svg]:size-3.5",
  sm: "h-8.5 gap-1.5 rounded-sm px-3 text-small pointer-coarse:h-10 pointer-coarse:after:-inset-y-0.5 [&_svg]:size-4",
  md: "h-9.5 gap-2 rounded-[11px] px-4 text-body pointer-coarse:h-11 [&_svg]:size-4",
  lg: "h-11.5 gap-2.5 rounded-[14px] px-5 text-body pointer-coarse:h-12 [&_svg]:size-4.5",
};

const ICON_SIZES: Record<Size, string> = {
  xs: "size-7 pointer-coarse:size-9 pointer-coarse:after:-inset-1",
  sm: "size-8.5 pointer-coarse:size-10 pointer-coarse:after:-inset-0.5",
  md: "size-9.5 pointer-coarse:size-11",
  lg: "size-11.5 pointer-coarse:size-12",
};

function buttonClass(variant: Variant, size: Size, className?: string): string {
  return cn(
    "inline-flex shrink-0 select-none items-center justify-center whitespace-nowrap font-[560]",
    "transition-[background-color,color,filter,scale] active:scale-[0.97]",
    "relative pointer-coarse:after:absolute pointer-coarse:after:inset-x-0",
    "disabled:pointer-events-none disabled:opacity-45 aria-disabled:pointer-events-none aria-disabled:opacity-45",
    VARIANTS[variant],
    SIZES[size],
    className,
  );
}

interface Look {
  /**
   * One primary button per screen: the thing people came to do. need is for what a person has to
   * decide, such as answers that differ, and for nothing else.
   */
  variant?: Variant;
  size?: Size;
  icon?: LucideIcon;
}

export function Button({
  variant = "secondary",
  size = "md",
  icon: Icon,
  loading = false,
  disabled,
  className,
  children,
  type = "button",
  ...props
}: ComponentProps<"button"> & Look & { loading?: boolean }) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={buttonClass(variant, size, className)}
      {...props}
    >
      {loading ? <Spinner /> : Icon && <Icon aria-hidden />}
      {children}
    </button>
  );
}

/** A link that looks like a button, for going somewhere. */
export function ButtonLink({
  variant = "secondary",
  size = "md",
  icon: Icon,
  className,
  children,
  ...props
}: LinkProps & Look) {
  return (
    <Link className={buttonClass(variant, size, className)} {...props}>
      {Icon && <Icon aria-hidden />}
      {children}
    </Link>
  );
}

/** Leads out of the app, in a tab of its own unless target says otherwise. */
export function OutsideLink({
  variant = "secondary",
  size = "md",
  icon: Icon,
  className,
  children,
  ...props
}: ComponentProps<"a"> & Look) {
  return (
    <a target="_blank" rel="noopener" className={buttonClass(variant, size, className)} {...props}>
      {children}
      {Icon && <Icon aria-hidden />}
    </a>
  );
}

/** Downloads a file that the API makes, such as a CSV. path starts after /api/v1. */
export function DownloadLink({
  path,
  query,
  variant = "secondary",
  size = "sm",
  children,
}: {
  path: string;
  query: Record<string, string | null | undefined>;
  children: ReactNode;
} & Omit<Look, "icon">) {
  const given = Object.entries(query).flatMap(([k, v]) => (v != null ? [[k, v]] : []));
  return (
    <a
      href={`/api/v1${path}?${new URLSearchParams(given)}`}
      download
      className={buttonClass(variant, size)}
    >
      <Download aria-hidden />
      {children}
    </a>
  );
}

interface IconLook {
  icon: LucideIcon;
  label: string;
  variant?: Variant;
  size?: Size;
  side?: "top" | "right" | "bottom" | "left";
}

const iconClass = (variant: Variant, size: Size, className?: string) =>
  buttonClass(
    variant,
    size,
    cn(
      "px-0 pointer-coarse:px-0 aria-pressed:bg-accent-soft aria-pressed:text-accent-ink",
      ICON_SIZES[size],
      className,
    ),
  );

/** A button with only an icon. The label is read aloud and shown as a tooltip. */
export function IconButton({
  icon: Icon,
  label,
  keys,
  variant = "ghost",
  size = "sm",
  pressed,
  side,
  className,
  ...props
}: Omit<ComponentProps<"button">, "children"> &
  IconLook & {
    /** The shortcut that does the same, shown in the tooltip. */
    keys?: string;
    pressed?: boolean;
  }) {
  return (
    <Tooltip content={label} keys={keys} side={side}>
      <button
        type="button"
        aria-label={label}
        aria-pressed={pressed}
        className={iconClass(variant, size, className)}
        {...props}
      >
        <Icon aria-hidden />
      </button>
    </Tooltip>
  );
}

/** An icon that goes somewhere. */
export function IconLink({
  icon: Icon,
  label,
  variant = "ghost",
  size = "sm",
  side,
  className,
  ...props
}: Omit<LinkProps, "children"> & IconLook) {
  return (
    <Tooltip content={label} side={side}>
      <Link aria-label={label} className={iconClass(variant, size, className)} {...props}>
        <Icon aria-hidden />
      </Link>
    </Tooltip>
  );
}

/** Text that acts like a link but does something on this page. */
export function TextButton({ className, ...props }: ComponentProps<"button">) {
  return (
    <button
      type="button"
      className={cn("rounded-xs text-accent-ink underline-offset-3 hover:underline", className)}
      {...props}
    />
  );
}

/** Buttons that belong together, with the space they need. */
export function Actions({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("flex flex-wrap items-center gap-2", className)}>{children}</div>;
}
