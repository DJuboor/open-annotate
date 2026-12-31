/** What a project's own model learned: read from the server, and said in words. */
import { api, type Schemas } from "@/api/client";

export type Learned = Schemas["ProjectLearned"];
export type Question = Schemas["LearnedQuestion"];
type Point = Schemas["LearnedPoint"];

/** Follows a project's own model, sooner while it learns. */
export function useLearned(projectId: string, enabled = true) {
  return api.useQuery(
    "get",
    "/projects/{project_id}/learned",
    { params: { path: { project_id: projectId } } },
    { enabled, refetchInterval: (q) => (q.state.data?.learning ? 1500 : 6000) },
  );
}

/** Whether the page has a part for what the project learned. Where people mark things, that is what
 * the page is about, so this part waits until there is something to see. */
export const isShown = (found: Learned, hasClasses: boolean): boolean =>
  found.can_learn &&
  (!hasClasses || found.questions.length > 0 || (found.finished >= found.needed && !found.problem));

/** So many compared answers make one place of the curve, or chance is all it shows. */
const ENOUGH = 60;

export interface Place {
  answers: number;
  compared: number;
  share: number;
}

/** How often it was right after each number of answers, each place taken with its neighbors. */
export function smooth(curve: Point[]): Place[] {
  return curve.map((point, i) => {
    let { compared, right } = point;
    for (let step = 1; compared < ENOUGH && step < curve.length; step++) {
      for (const next of [curve[i - step], curve[i + step]]) {
        compared += next?.compared ?? 0;
        right += next?.right ?? 0;
      }
    }
    return { answers: point.answers, compared, share: compared ? right / compared : 0 };
  });
}

/** How much it gained while the last half of the answers came in, and how much chance can make. */
export function gain(places: Place[]): { by: number; chance: number } | null {
  const last = places.at(-1);
  const half = last && places.findLast((p) => p.answers <= last.answers / 2);
  if (!half || last.answers < 100) return null;
  const spread = ({ share, compared }: Place) => (compared ? (share * (1 - share)) / compared : 1);
  return { by: last.share - half.share, chance: Math.sqrt(spread(half) + spread(last)) };
}

/** What is worth knowing about the curve, in one sentence. */
export function outlook(places: Place[]): string {
  const { by, chance } = gain(places) ?? { by: 0, chance: 1 };
  if (by >= Math.max(0.03, chance))
    return "It is still getting better, so more answers are worth it";
  if (by <= -Math.max(0.05, chance))
    return "It got worse lately. Perhaps the items changed, or the answers did";
  if (chance > 0.05) return "It is too early to say whether more answers make it better";
  return "More answers hardly make it better";
}

/** How many items it could finish, rounded so that it reads as the estimate it is. */
export function couldFinish({ rest }: Learned): number {
  if (!rest) return 0;
  const n = rest.share * rest.open;
  const step = n >= 1000 ? 100 : 10;
  return Math.floor(n / step) * step;
}

/** Whether to speak of it on the overview: it would save real work, and nobody uses it yet. */
export const isWorthIt = (found: Learned): boolean =>
  !found.asks_first && !found.proposes && couldFinish(found) >= 50;
