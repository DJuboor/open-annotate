/** Controls for the values of attributes and answers. */
import { type ComponentProps, useState } from "react";
import { cn } from "@/lib/cn";
import { Input, Slider, Textarea } from "@/ui";
import type { Attribute, Question } from "../types";
import { choicesOf } from "./answerKeys";
import { ChoiceButton, Choices, type Option } from "./Choices";
import type { Votes } from "./votes";

export { ChoiceButton };

type FieldLike = Pick<Attribute, "id" | "options"> & {
  type: Attribute["type"] | Question["type"];
  min?: number | null;
  max?: number | null;
};

/** A number between two ends, which is one row: its name, a slider and the value. */
export const isScale = ({ type, min, max }: FieldLike): boolean =>
  type === "number" && min != null && max != null && min < max;

/**
 * Several choices after one more click. One that stands alone takes the place of the others. The
 * order is that of the options, not of the clicks, so equal answers are equal.
 */
export function toggled(options: Option[] | undefined, chosen: unknown, id: string): string[] {
  const before = Array.isArray(chosen) ? (chosen as string[]) : [];
  const [all, added] = [options ?? [], !before.includes(id)];
  const alone = all.some((o) => o.id === id && o.alone);
  return all
    .filter((o) => (o.id === id ? added : before.includes(o.id) && !(added && (alone || o.alone))))
    .map((o) => o.id);
}

/** Edits one value. It gives null for a choice that is chosen again, "" or [] for no value. */
export function ValueField({
  field,
  value,
  onChange,
  disabled,
  numbered,
  oneLine,
  keysOf,
  suggested,
  votes,
  likely,
  placeholder,
  "aria-label": ariaLabel,
}: {
  field: FieldLike;
  value: unknown;
  onChange: (value: unknown) => void;
  disabled?: boolean;
  /**
   * The keys belong to it now: it shows the digits, or takes what somebody types. Leave it out
   * where they never do.
   */
  numbered?: boolean;
  /** Words without line breaks. Enter finishes them. */
  oneLine?: boolean;
  /** The key that chooses an option, where several fields share the digits. */
  keysOf?: (option: string) => string | undefined;
  /** The value comes from a model and waits for a person to choose it. */
  suggested?: boolean;
  /** What others said, while somebody decides between them. */
  votes?: Votes | null;
  /** The options that the item probably has, the likeliest first. */
  likely?: string[];
  /** What stands in an empty field for words. */
  placeholder?: string;
  "aria-label"?: string;
}) {
  const options = field.options ?? [];
  const countOf = (answer: unknown) => votes?.given.find((v) => v.value === answer)?.count;
  switch (field.type) {
    case "boolean":
      return (
        <div className="flex gap-1.5">
          {choicesOf(field).map(({ value: v, name, key }) => (
            <ChoiceButton
              key={name}
              pressed={value === v}
              suggested={suggested}
              disabled={disabled}
              number={numbered === undefined ? undefined : Number(key)}
              isWaiting={!numbered}
              votes={countOf(v)}
              onClick={() => onChange(value === v ? null : v)}
            >
              {name}
            </ChoiceButton>
          ))}
        </div>
      );
    case "rating":
      return (
        <div className="flex flex-wrap gap-1">
          {choicesOf(field).map(({ value: v, name, key }) => (
            <ChoiceButton
              key={name}
              pressed={value === v}
              suggested={suggested}
              disabled={disabled}
              keys={numbered !== undefined && key !== name ? key : undefined}
              isWaiting={!numbered}
              onClick={() => onChange(value === v ? null : v)}
              votes={countOf(v)}
              className={cn(
                "num min-w-9 justify-center pointer-coarse:min-w-11",
                countOf(v) ? "px-3" : "px-1.5",
              )}
            >
              {name}
            </ChoiceButton>
          ))}
        </div>
      );
    case "select":
    case "multiselect": {
      const several = field.type === "multiselect";
      const chosen = several
        ? Array.isArray(value)
          ? (value as string[])
          : []
        : value
          ? [value as string]
          : [];
      return (
        <Choices
          aria-label={ariaLabel}
          options={options}
          several={several}
          chosen={chosen}
          disabled={disabled}
          active={numbered}
          keysOf={keysOf}
          suggested={suggested}
          votes={votes}
          likely={likely}
          onPick={(id) =>
            onChange(several ? toggled(options, chosen, id) : id === value ? null : id)
          }
          onRemove={(id) => onChange(several ? toggled(options, chosen, id) : "")}
        />
      );
    }
    case "number":
      if (isScale(field))
        return (
          <Scale
            min={field.min!}
            max={field.max!}
            value={value as number | null}
            onChange={onChange}
            disabled={disabled}
            aria-label={ariaLabel ?? ""}
          />
        );
      return (
        <Input
          size="sm"
          type="number"
          step="any"
          aria-label={ariaLabel}
          disabled={disabled}
          min={field.min ?? undefined}
          max={field.max ?? undefined}
          value={(value as number | null) ?? ""}
          onChange={(e) => onChange(e.target.value === "" ? "" : e.target.valueAsNumber)}
          className="w-32"
        />
      );
    default:
      return (
        <Words
          aria-label={ariaLabel}
          placeholder={placeholder}
          disabled={disabled}
          value={(value as string | null) ?? ""}
          onChange={onChange}
          oneLine={oneLine}
        />
      );
  }
}

/** Words that somebody writes. Spaces and line breaks at their end are not part of them. */
export function Words({
  value,
  onChange,
  oneLine = false,
  className,
  ...props
}: {
  value: string;
  onChange: (value: string) => void;
  oneLine?: boolean;
} & Pick<ComponentProps<"textarea">, "className" | "disabled" | "placeholder" | "aria-label">) {
  // With the space at the end, after which the next word follows.
  const [typed, setTyped] = useState("");
  return (
    <Textarea
      {...props}
      rows={1}
      value={typed.trimEnd() === value ? typed : value}
      onChange={(e) => {
        const text = oneLine ? e.target.value.replace(/\s*\n\s*/g, " ") : e.target.value;
        setTyped(text);
        if (text.trimEnd() !== value) onChange(text.trimEnd());
      }}
      onKeyDown={(e) => {
        if (!oneLine || e.key !== "Enter" || e.metaKey || e.ctrlKey) return;
        e.preventDefault();
        e.currentTarget.blur();
      }}
      className={cn("px-2.5 py-1.5 text-small", className)}
    />
  );
}

/** A round step of which ten to twenty-five make up the scale. What is between is typed. */
function stepOf(range: number): number {
  const power = 10 ** Math.floor(Math.log10(range / 25));
  return [1, 2, 5, 10].map((n) => n * power).find((step) => range / step <= 25.001)!;
}

function Scale({
  min,
  max,
  value,
  onChange,
  disabled,
  "aria-label": label,
}: {
  min: number;
  max: number;
  value: number | null;
  onChange: (value: number | "") => void;
  disabled?: boolean;
  "aria-label": string;
}) {
  // One drag is one change, which is taken back at once.
  const [held, setHeld] = useState<number | null>(null);
  const shown = held ?? value;
  const step = stepOf(max - min);
  return (
    <div className="flex items-center gap-3">
      <Slider
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={shown}
        disabled={disabled}
        onChange={setHeld}
        onCommit={(v) => {
          setHeld(null);
          onChange(v);
        }}
      />
      <input
        type="number"
        inputMode="decimal"
        aria-label={`${label}, ${min} to ${max}`}
        placeholder="–"
        disabled={disabled}
        min={min}
        max={max}
        step={step}
        value={shown ?? ""}
        onChange={(e) => onChange(e.target.value === "" ? "" : e.target.valueAsNumber)}
        className="num h-6 w-13 shrink-0 rounded-sm bg-pressed px-1.5 text-right outline-none [appearance:textfield] placeholder:text-ink-4 focus:ring-[1.5px] focus:ring-accent disabled:bg-transparent pointer-coarse:h-9 pointer-coarse:text-body [&::-webkit-inner-spin-button]:appearance-none"
      />
    </div>
  );
}
