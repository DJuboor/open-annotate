/** How good the model is at a class: what of it is right, and what it found of all there is. */
import type { ReactNode } from "react";
import { api, refresh, type Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { count, plural } from "@/lib/format";
import { useCanInProject, useProject } from "@/shell/project";
import { Button, toast, toastError } from "@/ui";

type Share = Schemas["ShareOut"];
type FoundClass = Schemas["FoundClass"];

const BLIND = 5; // of 100 pictures, which people label without seeing suggestions

/** 0.713, 0.842 → 71–85%. Neither end promises more than was measured. */
const rangeOf = ({ low, high }: Share): string | null =>
  low === null || high === null ? null : `${Math.floor(low * 100)}–${Math.ceil(high * 100)}%`;

/** Whether what is left of a class can be kept without looking at it, as far as it is right. */
export const isRightEnough = (c: FoundClass) => c.left === 0 || c.precision_left.reaches;

/** Whether both numbers of a class reach the goal. */
export const isGoodEnough = (c: FoundClass) => isRightEnough(c) && c.recall.reaches;

/** A range in the list of classes. */
export function Range({ share, good }: { share: Share; good: boolean }) {
  const range = rangeOf(share);
  return (
    <span
      className={cn(
        "num w-15 shrink-0 text-right font-normal text-caption",
        range ? (good ? "text-good" : "text-ink-2") : "text-ink-3",
      )}
    >
      {range ?? "too few"}
    </span>
  );
}

/** What was measured about the class that is open, and what is still needed. */
export function Measured({ found, goal }: { found: FoundClass; goal: number }) {
  const { precision, precision_left: left, recall } = found;
  const isSurer = found.left > 0 && left.total < precision.total && rangeOf(left);
  // One in four counts, so for a small class it is less work to check all of it.
  const isSoonDone = left.missing === null || 4 * left.missing > found.left;
  const soon = `Check the ${found.left === 1 ? "one" : count(found.left)} that ${found.left === 1 ? "is" : "are"} left, and nothing has to be guessed.`;
  return (
    <div className="space-y-4 px-3 text-caption text-ink-2">
      <One title="Right among the marked" share={precision} goal={goal}>
        {precision.total > 0
          ? `${count(precision.right)} of ${plural(precision.total, "object")} that came by chance, in ${plural(precision.pictures, "picture")}. `
          : "One in four comes by chance, and these are counted. "}
        {isSurer && `Of those as sure as what is left: ${rangeOf(left)}. `}
        {found.left > 0 && !left.reaches && (isSoonDone ? soon : needed(left, goal))}
      </One>
      <One title="Found among all" share={recall} goal={goal}>
        This page cannot show what is missing. Pictures that people label without seeing suggestions
        can.{" "}
        {recall.total > 0 &&
          `The model has ${count(recall.right)} of ${plural(recall.total, "object")} that they found in ${plural(recall.pictures, "picture")}. `}
        {!recall.reaches && recall.total > 0 && needed(recall, goal)}
        {!recall.reaches && <MoreWithout />}
      </One>
    </div>
  );
}

/** What it takes until the lower end reaches the goal. */
function needed(share: Share, goal: number): string {
  const aim = `${Math.round(goal * 100)}%`;
  const { missing, missing_pictures: pictures, low, high } = share;
  if (missing === null)
    return high !== null && high < goal
      ? `That is less than ${aim}.`
      : `So far that looks like less than ${aim}.`;
  const more = `about ${count(roughly(missing))} more of these`;
  const where = pictures ? `, in about ${plural(roughly(pictures), "picture")}` : "";
  return low === null ? `It takes ${more}${where}.` : `To be sure of ${aim} takes ${more}${where}.`;
}

/** 139 → 140. These are estimates, and should not look like more. */
const roughly = (n: number): number => {
  const step = 10 ** Math.max(Math.floor(Math.log10(n)) - 1, 0);
  return Math.ceil(n / step) * step;
};

function One({
  title,
  share,
  goal,
  children,
}: {
  title: string;
  share: Share;
  goal: number;
  children: ReactNode;
}) {
  const range = rangeOf(share);
  return (
    <section>
      <h3 className="flex items-baseline justify-between gap-2 font-[600] text-ink text-small">
        {title}
        <span className={cn("num", !range && "font-normal text-ink-3")}>
          {range ?? "Too few to say"}
        </span>
      </h3>
      {range && (
        <div aria-hidden className="relative mt-1.5 h-1.5 rounded-full bg-pressed">
          <span
            className={cn(
              "absolute inset-y-0 rounded-full",
              share.reaches ? "bg-good" : "bg-accent",
            )}
            style={{ left: `${share.low! * 100}%`, right: `${(1 - share.high!) * 100}%` }}
          />
          <span
            className="absolute -inset-y-1 w-0.5 rounded-full bg-ink"
            style={{ left: `${goal * 100}%` }}
          />
        </div>
      )}
      <p className="num mt-1.5 text-pretty">{children}</p>
    </section>
  );
}

/** Lets people label a few pictures without suggestions, where nobody does that yet. */
function MoreWithout() {
  const project = useProject();
  const mayChange = useCanInProject("project.manage");
  const save = api.useMutation("patch", "/projects/{project_id}", {
    onSuccess: () => {
      toast(`${BLIND} of 100 pictures go to people without suggestions now`);
      return refresh("/projects/{project_id}", "/projects/{project_id}/objects");
    },
    onError: toastError,
  });
  if (!mayChange || project.workflow.blind_percent) return null;
  return (
    <Button
      size="sm"
      className="mt-2 flex"
      loading={save.isPending}
      onClick={() =>
        save.mutate({
          params: { path: { project_id: project.id } },
          body: { workflow: { ...project.workflow, blind_percent: BLIND } },
        })
      }
    >
      Let people label {BLIND} of 100 without suggestions
    </Button>
  );
}
