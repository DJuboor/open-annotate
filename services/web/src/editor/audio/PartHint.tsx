/** Which keys label parts of the same length, in place of the buttons for marking. */
import { Kbd } from "@/ui";
import { useClassRows } from "../panels/classList";

export function PartHint() {
  const digits = useClassRows().flatMap(({ digit }) => digit ?? []);
  const [first, last] = [digits[0], digits.at(-1)];
  if (!first || !last) return null;
  return (
    <p className="min-w-0 flex-1 basis-0 truncate px-1 text-ink-3 text-small">
      <Kbd keys={first} /> to <Kbd keys={last} /> label the marked part, with <Kbd keys="shift" />{" "}
      up to the next change
    </p>
  );
}
