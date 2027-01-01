/** The keys for recordings that are labeled in parts of the same length, for every such editor. */
import { useShortcuts } from "@/lib/shortcuts";
import { useClassRows } from "../panels/classList";
import type { Parts } from "./parts";

export function usePartKeys(parts: Parts | null, readOnly: boolean): void {
  const digits = useClassRows().flatMap(({ item, digit }) =>
    digit && parts?.isFor(item.id) ? [{ item, digit }] : [],
  );
  const way = "Finding the way";
  useShortcuts(
    [
      {
        keys: "arrowright",
        label: "Next part",
        group: way,
        repeat: true,
        run: () => parts?.step(1),
      },
      {
        keys: "arrowleft",
        label: "Previous part",
        group: way,
        repeat: true,
        run: () => parts?.step(-1),
      },
      {
        keys: "shift+arrowright",
        label: "Where the label changes next",
        group: way,
        repeat: true,
        run: () => parts?.jump(1),
      },
      {
        keys: "shift+arrowleft",
        label: "Where it changed before",
        group: way,
        repeat: true,
        run: () => parts?.jump(-1),
      },
      { keys: "g", label: "Next part without a label", group: way, run: () => parts?.next() },
    ],
    parts !== null,
  );
  useShortcuts(
    digits.map(({ item, digit }) => ({
      keys: `shift+${digit}`,
      label: `${item.name}, up to the next change`,
      group: "Classes",
      run: () => parts?.label(item.id, true),
    })),
    parts !== null && !readOnly,
  );
}
