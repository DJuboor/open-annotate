/** The filter for a time: the last days, or from one day until another. */
import { useState } from "react";
import { DAYS, daysInWords } from "@/lib/days";
import { Button } from "./button";
import { Field, Input } from "./field";
import type { Filter } from "./filters";

export const daysFilter = (
  about: Pick<Filter, "id" | "name" | "also">,
  written: string | null,
  onChange: (written: string | null) => void,
): Filter => ({
  ...about,
  value: written && daysInWords(written),
  onClear: () => onChange(null),
  edit: (close) => (
    <DaysForm
      value={written}
      onChange={(days) => {
        onChange(days);
        close();
      }}
    />
  ),
});

interface Days {
  from: string;
  to: string;
}
const daysOf = (value: string | null): Days => {
  const [from = "", to = ""] = value?.includes("..") ? value.split("..") : [];
  return { from, to };
};
const written = ({ from, to }: Days) => `${from}..${to}`;

/** The first and the last day, for a page that shows them all the time. */
export const DaysFields = (props: { value: string; onChange: (written: string) => void }) => (
  <DayFields value={daysOf(props.value)} onChange={(days) => props.onChange(written(days))} />
);

function DayFields({
  value,
  onChange,
  size,
}: {
  value: Days;
  onChange: (days: Days) => void;
  size?: "sm";
}) {
  return (
    <>
      <Field label="From">
        <Input
          type="date"
          size={size}
          value={value.from}
          max={value.to}
          onChange={(e) => onChange({ ...value, from: e.target.value })}
        />
      </Field>
      <Field label="To">
        <Input
          type="date"
          size={size}
          value={value.to}
          min={value.from}
          onChange={(e) => onChange({ ...value, to: e.target.value })}
        />
      </Field>
    </>
  );
}

function DaysForm({
  value,
  onChange,
}: {
  value: string | null;
  onChange: (value: string | null) => void;
}) {
  const [days, setDays] = useState(() => daysOf(value));
  const isEmpty = !days.from && !days.to;
  return (
    <div className="p-3">
      <div className="mb-3 flex flex-col gap-1.5">
        {Object.entries(DAYS).map(([last, text]) => (
          <Button
            key={last}
            size="sm"
            aria-pressed={value === last}
            className="justify-start aria-pressed:bg-pressed"
            onClick={() => onChange(last)}
          >
            {text}
          </Button>
        ))}
      </div>
      <form
        className="space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          onChange(isEmpty ? null : written(days));
        }}
      >
        <DayFields size="sm" value={days} onChange={setDays} />
        <Button type="submit" size="sm" className="w-full" disabled={isEmpty}>
          Show these days
        </Button>
      </form>
    </div>
  );
}
