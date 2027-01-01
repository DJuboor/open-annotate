/** How many episodes of a robot to take: a few to begin with, or all. */
import { count, plural } from "@/lib/format";
import { Field, Input } from "@/ui";

/** The number that was typed, as far as there are so many. 0 when it is none. */
export const episodesIn = (typed: string | null, all: number): number =>
  typed === null ? all : Math.min(all, Math.max(0, Math.floor(Number(typed)) || 0));

export const importEpisodes = (n: number): string => `Import ${plural(n, "episode")}`;

export function Episodes({
  all,
  typed,
  onChange,
}: {
  all: number;
  /** Null for all of them. */
  typed: string | null;
  onChange: (typed: string) => void;
}) {
  return (
    <div className="space-y-4">
      <div>
        <h3 className="num font-[620] text-heading">{plural(all, "episode")} of a robot</h3>
        <p className="max-w-[65ch] text-pretty text-body text-ink-2">
          This is a dataset of LeRobot. Each episode becomes a recording with a channel for every
          joint, and its cameras beside it.
        </p>
      </div>
      <Field
        label="How many episodes"
        hint="They are taken from the first one on. Import again later for more."
      >
        <Input
          type="number"
          min={1}
          max={all}
          className="num w-32"
          value={typed ?? String(all)}
          aria-label={`How many of ${count(all)} episodes`}
          onChange={(e) => onChange(e.target.value)}
        />
      </Field>
    </div>
  );
}
