/**
 * One answer for a whole area of the map. The area is rarely right at first, so people look at a
 * few photos from its border, the border moves to where they say it is, and what they say about
 * photos drawn at random tells how much of the area is right.
 */
import { Check, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { http, type Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { count, percent } from "@/lib/format";
import { countBits, fromBase64, toBase64 } from "@/map/bits";
import { useProject } from "@/shell/project";
import { Button, Checkbox, Skeleton, Swatch, Thumb, toastError } from "@/ui";
import { items as inItems } from "../projects/workflow";
import { useKnown } from "./data";
import { effectInWords, toLabelInWords } from "./labeled";
import { type Answers, OneAnswer, questionsForAreas, useAnswerAll, useEffectOf } from "./OneAnswer";
import { PanelHead, useMoreRoom } from "./Panel";
import { countValues } from "./slices";
import type { MapState } from "./state";

type Question = Schemas["Question"];
type Card = Schemas["CardOut"];
type Refined = Schemas["Refined"];

export function LabelArea({ map, onBack }: { map: MapState; onBack: () => void }) {
  const project = useProject();
  const area = map.area!;
  const chosen = useMemo(
    () => ({ filter: { points: { map_id: map.made.id, bits: toBase64(area) } } }),
    [map.made.id, area],
  );
  const [checking, setChecking] = useState<{ answers: Answers; name: string } | null>(null);
  const likely = useLikely(map, questionsForAreas(project.label_schema)[0]!);
  const grow = useMoreRoom();
  useEffect(() => grow(), [grow]);
  const done = () => {
    map.setArea(null);
    onBack();
  };
  if (checking)
    return <Border map={map} {...checking} onBack={() => setChecking(null)} onDone={done} />;
  return (
    <>
      <PanelHead title="Give them one answer" onBack={onBack} />
      <div className="px-4 pb-4">
        <OneAnswer
          chosen={chosen}
          onDone={done}
          renew={map.items.renew}
          first={(choose) =>
            likely.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-1.5">
                {likely.map((option) => (
                  <Button key={option.id} size="sm" onClick={() => choose(option.id)}>
                    {option.color && <Swatch color={option.color} />}
                    {option.name}
                    <span className="num text-ink-3">{percent(option.share)}</span>
                  </Button>
                ))}
              </div>
            )
          }
          otherwise={(answers, name) => (
            <Button
              variant="ghost"
              className="w-full"
              onClick={() => setChecking({ answers, name })}
            >
              Check the border of the area first
            </Button>
          )}
        />
      </div>
    </>
  );
}

/** What people answered most in and around an area, when the map is colored by that question. */
function useLikely({ layer, area }: MapState, question: Question) {
  return useMemo(() => {
    if (layer?.by !== `answer:${question.id}` || !area) return [];
    const counts = countValues(layer, area);
    const sum = counts.reduce((a, b) => a + b, 0);
    return (question.options ?? [])
      .map((option) => ({
        ...option,
        share: (counts[layer.values.findIndex((v) => v.value === option.id)] ?? 0) / sum,
      }))
      .filter((option) => option.share >= 0.05)
      .sort((a, b) => b.share - a.share)
      .slice(0, 3);
  }, [layer, area, question]);
}

/** Looking at some of an area, a dozen at a time, until its border is where it belongs. */
function Border({
  map,
  answers,
  name,
  onBack,
  onDone,
}: {
  map: MapState;
  answers: Answers;
  name: string;
  onBack: () => void;
  onDone: () => void;
}) {
  const project = useProject();
  const { items, setArea, setBright, made } = map;
  const area = map.area!;
  useKnown(items);
  const said = useRef({ fits: [] as number[], misses: [] as number[], atRandom: [] as number[] });
  const [found, setFound] = useState<Refined | null>(null);
  const [misses, setMisses] = useState<ReadonlySet<number>>(new Set());
  const [busy, setBusy] = useState(true);
  const [finish, setFinish] = useState(true);
  const hasMarks = !!(
    project.label_schema.classes?.length || project.label_schema.relations?.length
  );
  const finishes = finish && !hasMarks;
  const asked: Card[] = found?.ask ?? [];

  const refine = async (bits: string) => {
    setBusy(true);
    try {
      const { fits, misses, atRandom } = said.current;
      const { data } = await http.POST("/projects/{project_id}/areas/refine", {
        params: { path: { project_id: project.id } },
        body: { points: { map_id: made.id, bits }, fits, misses, at_random: atRandom },
      });
      items.need(data!.ask.map((c) => c.n));
      setFound(data!);
      setMisses(new Set());
      setArea(fromBase64(data!.bits));
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the first cards are needed
  useEffect(() => {
    void refine(toBase64(area));
    return () => setBright(null);
  }, []);

  const take = () => {
    for (const { n, at_random } of asked) {
      said.current[misses.has(n) ? "misses" : "fits"].push(n);
      if (at_random) said.current.atRandom.push(n);
    }
  };
  const { give, isPending } = useAnswerAll(name, onDone, items.renew);
  const points = { map_id: made.id, bits: toBase64(without(area, misses)) };
  const { data: effect } = useEffectOf({ filter: { points } }, answers, finishes);
  const changes = effect ? effect.first + effect.corrected : 0;
  const estimate = found?.estimate;
  const moved = found && (found.added > 0 || found.removed > 0);
  return (
    <>
      <PanelHead title={name} onBack={onBack} />
      <div className="px-4 pb-4">
        <p className="text-pretty text-ink-2 text-small">
          {asked.length
            ? "These are from the border. Tap those that are something else."
            : busy
              ? "Finding the ones that are hardest to tell."
              : "There is nothing left to ask about this area."}
        </p>
        <div className="mt-3 grid grid-cols-3 gap-1.5" aria-busy={busy}>
          {busy && !asked.length
            ? Array.from({ length: 12 }, (_, i) => (
                <Skeleton key={i} className="aspect-square h-auto w-full rounded-sm" />
              ))
            : asked.map(({ n }) => {
                const item = items.at(n);
                const isMiss = misses.has(n);
                return (
                  <button
                    key={n}
                    type="button"
                    aria-pressed={isMiss}
                    aria-label={`${item?.key ?? "Item"}: ${isMiss ? "something else" : name}`}
                    disabled={busy}
                    onClick={() => {
                      const next = new Set(misses);
                      if (!next.delete(n)) next.add(n);
                      setMisses(next);
                    }}
                    className="relative rounded-sm transition-[scale] active:scale-[0.96]"
                  >
                    {item ? (
                      <Thumb
                        item={item}
                        className={cn(
                          "aspect-square w-full rounded-sm transition-opacity",
                          (isMiss || busy) && "opacity-35",
                        )}
                      />
                    ) : (
                      <Skeleton className="aspect-square h-auto w-full rounded-sm" />
                    )}
                    <span
                      aria-hidden
                      className={cn(
                        "absolute right-1.5 bottom-1.5 grid size-6 place-items-center rounded-full shadow-pop",
                        isMiss ? "bg-raised text-ink" : "bg-accent text-on-accent",
                      )}
                    >
                      {isMiss ? (
                        <X className="size-3.5" strokeWidth={2.5} />
                      ) : (
                        <Check className="size-3.5" strokeWidth={2.75} />
                      )}
                    </span>
                  </button>
                );
              })}
        </div>
        {asked.length > 0 && (
          <Button
            className="mt-3 w-full"
            loading={busy}
            onClick={() => {
              take();
              void refine(found!.bits);
            }}
          >
            {misses.size ? "Move the border" : "All of these fit"}
          </Button>
        )}
        <div className="mt-4 border-t pt-3.5">
          <p className="num text-small" aria-live="polite">
            {moved ? (
              <>
                <span className="font-[600]">{count(found.count)}</span> now
                {found.added > 0 && `, ${count(found.added)} more`}
                {found.removed > 0 && `, ${count(found.removed)} fewer`}
              </>
            ) : (
              <span className="font-[600]">{inItems(countBits(area), project.modality)}</span>
            )}
          </p>
          <p className="num mt-0.5 text-pretty text-caption text-ink-2">
            {estimate
              ? `Of ${count(estimate.checked)} drawn at random, ${count(estimate.right)} fit. So between ${percent(estimate.low)} and ${percent(estimate.high)} of the area are right.`
              : "After a few more you see how much of the area is right."}
          </p>
          {hasMarks && (
            <p className="mt-2 text-pretty text-caption text-ink-2">
              People still mark the objects in them, so the answers are filled in for them to check.
            </p>
          )}
          {!hasMarks && (
            <Checkbox className="mt-3" checked={!finish} onChange={(on) => setFinish(!on)}>
              Have people confirm each one
            </Checkbox>
          )}
          {effect && (
            <p className="num mt-3 text-pretty text-caption text-ink-2">
              {effectInWords(effect, project.modality)}
            </p>
          )}
          <Button
            variant="primary"
            className="mt-3 w-full"
            loading={isPending}
            disabled={busy || !changes}
            onClick={() => {
              take();
              give({
                filter: { points },
                answers,
                checked: estimate?.checked ?? 0,
                right: estimate?.right ?? 0,
                finish: finishes,
              });
            }}
          >
            {!effect || !changes
              ? "Nothing to change"
              : finishes
                ? toLabelInWords(effect, name, project.modality)
                : `Fill in ${name} for ${inItems(changes, project.modality)}`}
          </Button>
        </div>
      </div>
    </>
  );
}

/** An area without some points. */
function without(area: MapState["codes"], points: ReadonlySet<number>): MapState["codes"] {
  const next = area.slice();
  for (const n of points) next[n >> 3]! &= ~(1 << (n & 7));
  return next;
}
