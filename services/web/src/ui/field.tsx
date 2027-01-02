import { Check, ChevronDown, Minus, Search, X } from "lucide-react";
import {
  Checkbox as RadixCheckbox,
  Select as RadixSelect,
  Slider as RadixSlider,
  Switch as RadixSwitch,
  Tooltip as RadixTooltip,
  ToggleGroup,
} from "radix-ui";
import {
  type ComponentProps,
  createContext,
  type ReactElement,
  type ReactNode,
  use,
  useId,
  useLayoutEffect,
  useRef,
} from "react";
import { cn } from "@/lib/cn";
import { backToWork } from "@/lib/shortcuts";
import { Info } from "./info";

interface FieldState {
  id: string;
  describedBy?: string;
  invalid: boolean;
}
const FieldContext = createContext<FieldState | null>(null);

/** What a control needs so that its label, hint and error belong to it. */
export function useFieldProps(id?: string) {
  const field = use(FieldContext);
  return {
    id: id ?? field?.id,
    "aria-describedby": field?.describedBy,
    "aria-invalid": field?.invalid || undefined,
  };
}

/** A label of one or two words, its control, and below it what is wrong. */
export function Field({
  label,
  hint,
  note,
  error,
  optional = false,
  children,
  className,
}: {
  label: ReactNode;
  /** Explains the label to whoever points at the sign after it. */
  hint?: ReactNode;
  /** What is true right now, such as how many it will be. Everybody sees it. */
  note?: ReactNode;
  error?: string | null;
  optional?: boolean;
  children: ReactNode;
  className?: string;
}) {
  const id = useId();
  const below = error || note;
  const described = [hint && `${id}-hint`, below && `${id}-note`].filter(Boolean).join(" ");
  return (
    <FieldContext value={{ id, describedBy: described || undefined, invalid: !!error }}>
      <div className={cn("flex min-w-0 flex-col gap-1.5", className)}>
        <div className="flex items-center gap-1">
          <label htmlFor={id} className="font-[560] text-small">
            {label}
            {optional && <span className="ml-1.5 font-normal text-ink-3">optional</span>}
          </label>
          <Info>{hint}</Info>
        </div>
        {hint && (
          <span id={`${id}-hint`} hidden>
            {hint}
          </span>
        )}
        {children}
        {below && (
          <p
            id={`${id}-note`}
            role={error ? "alert" : undefined}
            className={cn("text-small", error ? "text-bad" : "text-ink-3")}
          >
            {below}
          </p>
        )}
      </div>
    </FieldContext>
  );
}

const CONTROL = cn(
  "w-full min-w-0 rounded-sm border border-line bg-field text-body text-ink",
  "transition-[background-color,border-color,box-shadow] placeholder:text-ink-3 hover:border-line-2",
  "focus-visible:border-accent focus-visible:bg-surface focus-visible:outline-3 focus-visible:outline-accent/20 focus-visible:outline-offset-0",
  "aria-invalid:border-bad disabled:cursor-not-allowed disabled:opacity-55",
);

const HEIGHTS = {
  xs: "h-7 rounded-[9px] px-2.5 text-small pointer-coarse:h-9",
  sm: "h-8.5 px-3 text-small pointer-coarse:h-11",
  md: "h-10 rounded-[11px] px-3.5 pointer-coarse:h-11.5",
  lg: "h-14 rounded-md px-4.5 text-heading", // the only question on a page
};
type ControlSize = keyof typeof HEIGHTS;

export function Input({
  size = "md",
  className,
  id,
  ...props
}: Omit<ComponentProps<"input">, "size"> & { size?: ControlSize }) {
  return (
    <input
      dir="auto"
      {...useFieldProps(id)}
      className={cn(CONTROL, HEIGHTS[size], className)}
      {...props}
    />
  );
}

/** A text area that grows with its text. */
export function Textarea({ className, id, value, rows = 3, ...props }: ComponentProps<"textarea">) {
  const ref = useRef<HTMLTextAreaElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the height follows the text
  useLayoutEffect(() => {
    const area = ref.current!;
    const measure = () => {
      area.style.height = "auto";
      // Nothing can be measured while it is hidden, as in a sheet that is not open yet.
      if (area.scrollHeight) area.style.height = `${area.scrollHeight + 2}px`;
    };
    measure();
    let width = area.clientWidth;
    const observer = new ResizeObserver(() => {
      if (area.clientWidth === width) return;
      width = area.clientWidth;
      measure();
    });
    observer.observe(area);
    return () => observer.disconnect();
  }, [value]);
  return (
    <textarea
      ref={ref}
      dir="auto"
      {...useFieldProps(id)}
      rows={rows}
      value={value}
      className={cn(CONTROL, "max-h-[60vh] resize-none rounded-[11px] px-3.5 py-2.5", className)}
      {...props}
    />
  );
}

/** A search box. Escape clears it. */
export function SearchInput({
  value,
  onChange,
  placeholder = "Search",
  size = "sm",
  className,
  ...props
}: {
  value: string;
  onChange: (value: string) => void;
  size?: ControlSize;
} & Omit<ComponentProps<"input">, "size" | "onChange" | "value">) {
  return (
    <div className={cn("relative w-60 max-sm:min-w-0 max-sm:flex-1", className)}>
      <Search
        aria-hidden
        className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-3"
      />
      <Input
        type="text"
        role="searchbox"
        aria-label={placeholder}
        placeholder={placeholder}
        size={size}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && value) {
            e.stopPropagation();
            onChange("");
          }
        }}
        className="pr-8 pl-9 placeholder-shown:pr-3 placeholder-shown:text-ellipsis"
        {...props}
      />
      {value && (
        <button
          type="button"
          aria-label="Clear"
          onClick={() => onChange("")}
          className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded-full text-ink-3 hover:bg-hover hover:text-ink pointer-coarse:size-9"
        >
          <X className="size-3.5" aria-hidden />
        </button>
      )}
    </div>
  );
}

export interface Choice<T extends string = string> {
  value: T;
  label: ReactNode;
  /** Explains the choice while somebody points at it, and below it where nobody can point. */
  description?: string;
  disabled?: boolean;
}

/** A menu of a few options. Use Combobox when there are more than about ten. */
export function Select<T extends string>({
  value,
  onChange,
  options,
  placeholder = "Choose…",
  size = "md",
  disabled,
  className,
  "aria-label": ariaLabel,
}: {
  value: T | null | undefined;
  onChange: (value: T) => void;
  options: Choice<T>[];
  placeholder?: string;
  size?: ControlSize;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
}) {
  const opener = useRef<HTMLButtonElement>(null);
  return (
    <RadixSelect.Root
      value={value ?? ""}
      onValueChange={(v) => onChange(v as T)}
      disabled={disabled}
    >
      <RadixSelect.Trigger
        ref={opener}
        {...useFieldProps()}
        aria-label={ariaLabel}
        className={cn(
          CONTROL,
          HEIGHTS[size],
          "inline-flex items-center justify-between gap-2 text-left data-[placeholder]:text-ink-3",
          className,
        )}
      >
        <span className="truncate">
          <RadixSelect.Value placeholder={placeholder} />
        </span>
        <RadixSelect.Icon>
          <ChevronDown className="size-3.5 text-ink-3" aria-hidden />
        </RadixSelect.Icon>
      </RadixSelect.Trigger>
      <RadixSelect.Portal>
        <RadixSelect.Content
          position="popper"
          onCloseAutoFocus={(e) => backToWork(e, opener.current)}
          sideOffset={6}
          className="z-70 max-h-(--radix-select-content-available-height) min-w-(--radix-select-trigger-width) max-w-96 animate-pop overflow-hidden rounded-md bg-raised shadow-pop"
        >
          <RadixSelect.Viewport className="p-1.5">
            {options.map((c) => (
              <Explained key={c.value} by={c.description}>
                <RadixSelect.Item
                  value={c.value}
                  disabled={c.disabled}
                  className="relative flex cursor-pointer select-none items-start gap-2 rounded-sm py-2 pr-3.5 pl-8 text-small outline-none data-[disabled]:pointer-events-none data-[highlighted]:bg-hover data-[disabled]:text-ink-4 pointer-coarse:py-3"
                >
                  <RadixSelect.ItemIndicator className="absolute top-2.5 left-2.5 pointer-coarse:top-3.5">
                    <Check className="size-4 text-accent-ink" aria-hidden />
                  </RadixSelect.ItemIndicator>
                  <span>
                    <RadixSelect.ItemText>{c.label}</RadixSelect.ItemText>
                    {c.description && (
                      <span className="mt-0.5 block text-caption text-ink-3 pointer-fine:hidden">
                        {c.description}
                      </span>
                    )}
                  </span>
                </RadixSelect.Item>
              </Explained>
            ))}
          </RadixSelect.Viewport>
        </RadixSelect.Content>
      </RadixSelect.Portal>
    </RadixSelect.Root>
  );
}

/** Explains an option of a menu beside it, while the pointer or the arrow keys are on it. */
function Explained({ by, children }: { by: string | undefined; children: ReactElement }) {
  if (!by) return children;
  return (
    <RadixTooltip.Provider delayDuration={80}>
      <RadixTooltip.Root>
        <RadixTooltip.Trigger asChild>{children}</RadixTooltip.Trigger>
        <RadixTooltip.Portal>
          <RadixTooltip.Content
            side="right"
            sideOffset={12}
            collisionPadding={8}
            className="z-80 max-w-64 animate-fade text-pretty rounded-[9px] bg-ink px-3 py-2 font-[520] text-canvas text-caption pointer-coarse:hidden"
          >
            {by}
          </RadixTooltip.Content>
        </RadixTooltip.Portal>
      </RadixTooltip.Root>
    </RadixTooltip.Provider>
  );
}

/** Two to five options side by side, for modes and views. */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
  size = "sm",
  className,
  "aria-label": ariaLabel,
}: {
  value: T | null;
  onChange: (value: T) => void;
  options: { value: T; label: ReactNode; title?: string }[];
  size?: "xs" | "sm";
  className?: string;
  "aria-label": string;
}) {
  return (
    <ToggleGroup.Root
      type="single"
      aria-label={ariaLabel}
      value={value ?? ""}
      onValueChange={(v) => v && onChange(v as T)}
      className={cn(
        "inline-flex bg-pressed p-0.75",
        size === "xs" ? "rounded-[9px]" : "rounded-[11px]",
        className,
      )}
    >
      {options.map((c) => (
        <ToggleGroup.Item
          key={c.value}
          value={c.value}
          title={c.title}
          className={cn(
            "inline-flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap px-3 font-[560] text-ink-3 text-small",
            "transition-[background-color,color,box-shadow] duration-200 hover:text-ink [&_svg]:size-4",
            "relative after:absolute after:inset-x-0 pointer-fine:after:hidden",
            "data-[state=on]:bg-raised data-[state=on]:text-ink data-[state=on]:shadow-card dark:data-[state=on]:bg-line-2",
            size === "xs"
              ? "h-5.5 rounded-[6px] after:-inset-y-1.5 pointer-coarse:h-8"
              : "h-7 rounded-[8px] after:-inset-y-1 pointer-coarse:h-9",
          )}
        >
          {c.label}
        </ToggleGroup.Item>
      ))}
    </ToggleGroup.Root>
  );
}

/** A tick box, with its text when children are given. */
export function Checkbox({
  checked,
  onChange,
  children,
  hint,
  note,
  disabled,
  className,
  "aria-label": ariaLabel,
}: {
  checked: boolean | "indeterminate";
  onChange: (checked: boolean) => void;
  children?: ReactNode;
  /** Explains the text to whoever points at the sign after it. */
  hint?: ReactNode;
  /** What is true right now. Everybody sees it. */
  note?: ReactNode;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
}) {
  const id = useId();
  const box = (
    <RadixCheckbox.Root
      id={id}
      checked={checked}
      onCheckedChange={(v) => onChange(v === true)}
      disabled={disabled}
      aria-label={ariaLabel}
      className={cn(
        "relative grid size-4.5 shrink-0 place-items-center rounded-xs border-[1.5px] border-ink-4 text-on-accent transition-colors hover:border-ink-3 disabled:opacity-45",
        "after:absolute after:-inset-[14.5px] pointer-fine:after:hidden", // room for a finger
        "data-[state=checked]:border-accent data-[state=indeterminate]:border-accent data-[state=checked]:bg-accent data-[state=indeterminate]:bg-accent",
        !children && className,
      )}
    >
      <RadixCheckbox.Indicator className="animate-pop">
        {checked === "indeterminate" ? (
          <Minus className="size-3" style={{ strokeWidth: 3.5 }} aria-hidden />
        ) : (
          <Check className="size-3" style={{ strokeWidth: 3.5 }} aria-hidden />
        )}
      </RadixCheckbox.Indicator>
    </RadixCheckbox.Root>
  );
  if (!children) return box;
  return (
    <div className={cn("flex items-start gap-2.5", className)}>
      <span className="mt-0.5 flex">{box}</span>
      <div className="min-w-0">
        <label
          htmlFor={id}
          className={cn(
            "text-body pointer-coarse:-my-2.5 pointer-coarse:inline-block pointer-coarse:py-2.5",
            !disabled && "cursor-pointer",
          )}
        >
          {children}
        </label>
        <Info className="ml-1">{hint}</Info>
        {note && <p className="text-ink-3 text-small">{note}</p>}
      </div>
    </div>
  );
}

/** On or off, taking effect at once. */
export function Switch({
  checked,
  onChange,
  disabled,
  "aria-label": ariaLabel,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  "aria-label"?: string;
}) {
  return (
    <RadixSwitch.Root
      {...useFieldProps()}
      checked={checked}
      onCheckedChange={onChange}
      disabled={disabled}
      aria-label={ariaLabel}
      className="group relative h-6 w-10.5 shrink-0 rounded-full bg-ink-4 p-[3px] transition-colors duration-200 after:absolute after:-inset-2.5 disabled:opacity-45 data-[state=checked]:bg-accent pointer-fine:after:hidden"
    >
      <RadixSwitch.Thumb className="block h-4.5 w-4.5 rounded-full bg-white shadow-card transition-[transform,width] duration-250 group-active:w-5.5 data-[state=checked]:translate-x-4.5 group-active:data-[state=checked]:translate-x-3.5 dark:data-[state=checked]:bg-on-accent" />
    </RadixSwitch.Root>
  );
}

/**
 * A value on a scale, when seeing the effect matters more than the number. Without a value the
 * handle is hollow and waits at the start.
 */
export function Slider({
  value,
  onChange,
  onCommit,
  min,
  max,
  step = 1,
  disabled,
  "aria-label": ariaLabel,
}: {
  value: number | null;
  onChange: (value: number) => void;
  /** Somebody let go of it. */
  onCommit?: (value: number) => void;
  min: number;
  max: number;
  step?: number;
  disabled?: boolean;
  "aria-label": string;
}) {
  const none = value === null;
  return (
    <RadixSlider.Root
      // One step before the start, so that the first press counts, also at the start.
      value={[value ?? min - step]}
      onValueChange={([v]) => onChange(v!)}
      onValueCommit={([v]) => onCommit?.(v!)}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      className="relative flex h-6 w-full touch-none select-none items-center data-disabled:opacity-45"
    >
      <RadixSlider.Track className="relative h-1.5 grow overflow-hidden rounded-full bg-pressed">
        {!none && <RadixSlider.Range className="absolute h-full rounded-full bg-accent" />}
      </RadixSlider.Track>
      <RadixSlider.Thumb
        aria-label={ariaLabel}
        {...(none && { "aria-valuenow": undefined, "aria-valuetext": "Nothing chosen" })}
        className={cn(
          "block size-4.5 rounded-full transition-[scale] active:scale-115 pointer-coarse:size-6",
          none ? "border-2 border-ink-4 bg-surface" : "bg-white shadow-pop ring-1 ring-line-2",
        )}
      />
    </RadixSlider.Root>
  );
}
