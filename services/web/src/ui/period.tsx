/** Choosing the days a report is about. */
import { CalendarDays, Check } from "lucide-react";
import { useState } from "react";
import { date } from "@/lib/format";
import { daysOf, type Period, PRESETS, type Preset } from "@/lib/period";
import { Button } from "./button";
import { Field, Input } from "./field";
import { Popover } from "./overlay";

/** A date without a time is the same day everywhere. */
const day = (value: string) => date(`${value}T12:00:00`);
const LONGEST = 731 * 86_400_000;

export const periodInWords = (p: Period): string =>
  p.preset ? PRESETS[p.preset] : `${day(p.since)} to ${day(p.until)}`;

export function PeriodPicker({
  value,
  onChange,
}: {
  value: Period;
  onChange: (p: Period) => void;
}) {
  const [open, setOpen] = useState(false);
  const [since, setSince] = useState(value.since);
  const [until, setUntil] = useState(value.until);
  const problem =
    since > until
      ? "The first day is after the last day"
      : Date.parse(until) - Date.parse(since) > LONGEST
        ? "Choose at most two years"
        : null;
  return (
    <Popover
      open={open}
      onOpenChange={(on) => {
        setOpen(on);
        setSince(value.since);
        setUntil(value.until);
      }}
      align="end"
      className="w-88 p-0"
      trigger={
        <Button size="sm" icon={CalendarDays}>
          {periodInWords(value)}
        </Button>
      }
    >
      <ul className="grid grid-cols-2 p-1.5">
        {Object.entries(PRESETS).map(([id, name]) => (
          <li key={id}>
            <button
              type="button"
              aria-pressed={value.preset === id}
              onClick={() => {
                onChange({ ...daysOf(id as Preset), preset: id as Preset });
                setOpen(false);
              }}
              className="flex h-9 w-full items-center gap-2.5 rounded-sm px-2.5 text-small hover:bg-hover pointer-coarse:h-11"
            >
              <span className="grid size-4 place-items-center">
                {value.preset === id && <Check className="size-4" aria-hidden />}
              </span>
              {name}
            </button>
          </li>
        ))}
      </ul>
      <form
        className="border-t p-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (problem || !since || !until) return;
          onChange({ since, until, preset: null });
          setOpen(false);
        }}
      >
        <div className="grid grid-cols-2 gap-2">
          <Field label="From">
            <Input
              type="date"
              size="sm"
              required
              value={since}
              onChange={(e) => setSince(e.target.value)}
            />
          </Field>
          <Field label="To">
            <Input
              type="date"
              size="sm"
              required
              value={until}
              onChange={(e) => setUntil(e.target.value)}
            />
          </Field>
        </div>
        {problem && <p className="mt-2 text-bad text-small">{problem}</p>}
        <Button type="submit" size="sm" className="mt-3 w-full" disabled={!!problem}>
          Show these days
        </Button>
      </form>
    </Popover>
  );
}
