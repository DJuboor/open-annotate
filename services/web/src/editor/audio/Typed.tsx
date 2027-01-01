/** A number that somebody types, and that counts once they are done with it. */
import { useEffect, useState } from "react";
import { Field, Input } from "@/ui";

export function Typed({
  label,
  value,
  placeholder,
  onChange,
  disabled,
}: {
  label: string;
  value: number | null;
  /** What an empty field stands for. Without it, an empty field goes back to what it was. */
  placeholder?: string;
  onChange: (value: number | null) => void;
  disabled?: boolean;
}) {
  const said = value === null ? "" : String(value);
  const [text, setText] = useState(said);
  useEffect(() => setText(said), [said]);
  const finish = () => {
    const number = Number(text.trim().replace(",", "."));
    if (!text.trim() && placeholder !== undefined) return onChange(null);
    if (!text.trim() || !Number.isFinite(number) || number < 0) return setText(said);
    setText(String(number));
    if (number !== value) onChange(number);
  };
  return (
    <Field label={label}>
      <Input
        size="sm"
        className="num"
        inputMode="decimal"
        value={text}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(e) => setText(e.target.value)}
        onBlur={finish}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          finish();
        }}
      />
    </Field>
  );
}
