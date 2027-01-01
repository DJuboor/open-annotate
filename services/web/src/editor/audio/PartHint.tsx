/** Which keys label parts of the same length, in place of the buttons for marking. */
import { Kbd } from "@/ui";
import { type ClassRow, useClassRows } from "../panels/classList";
import type { Parts } from "./parts";

export function PartHint({ parts }: { parts: Parts }) {
  const rows = useClassRows().filter((r) => r.digit);
  const from = (some: ClassRow[]) => (
    <>
      <Kbd keys={some[0]!.digit!} />
      {some.length > 1 && (
        <>
          {" "}
          to <Kbd keys={some.at(-1)!.digit!} />
        </>
      )}
    </>
  );
  const own = rows.filter((r) => parts.isFor(r.item.id));
  const others = rows.filter((r) => !parts.isFor(r.item.id));
  if (!own.length) return null;
  return (
    <p className="min-w-0 flex-1 basis-0 truncate px-1 text-ink-3 text-small">
      {from(own)} label the marked part
      {others.length > 0 ? (
        <>, {from(others)} begin and end a label at the pointer</>
      ) : (
        <>
          , with <Kbd keys="shift" /> up to the next change
        </>
      )}
    </p>
  );
}
