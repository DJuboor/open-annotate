/** Differences between two versions in words, those that touch labels first. */
import { TriangleAlert } from "lucide-react";
import { useState } from "react";
import type { Schemas } from "@/api/client";
import { count } from "@/lib/format";
import { TextButton } from "@/ui";

type Change = Schemas["SchemaChange"];
const FIRST = 12;

function labels({ label_count: n, exact, breaking }: Change): string | null {
  if (!n || !breaking) return null;
  const about = exact ? count(n) : `Up to ${count(n)}`;
  return `${about} ${n === 1 ? "label no longer fits" : "labels no longer fit"}`;
}

export function ChangeList({ changes, className }: { changes: Change[]; className?: string }) {
  const [all, setAll] = useState(false);
  const rank = (c: Change) => (c.breaking && c.label_count ? 0 : c.breaking ? 1 : 2);
  const sorted = changes.toSorted((a, b) => rank(a) - rank(b) || b.label_count - a.label_count);
  const shown = all ? sorted : sorted.slice(0, FIRST);
  return (
    <div className={className} data-changes>
      <ul className="space-y-2 text-body">
        {shown.map((c) => {
          const effect = labels(c);
          return (
            <li key={`${c.kind} ${c.path} ${c.message}`} className="flex items-start gap-2">
              {effect ? (
                <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />
              ) : (
                <span className="mt-2 mr-1.5 ml-1.5 size-1 shrink-0 rounded-full bg-ink-4" />
              )}
              <span className={"min-w-0 [overflow-wrap:anywhere]"}>
                {c.message}
                {effect && <span className="num block text-ink-2 text-small">{effect}</span>}
              </span>
            </li>
          );
        })}
      </ul>
      {sorted.length > shown.length && (
        <TextButton className="mt-2 text-small" onClick={() => setAll(true)}>
          Show {sorted.length - shown.length} more
        </TextButton>
      )}
    </div>
  );
}
