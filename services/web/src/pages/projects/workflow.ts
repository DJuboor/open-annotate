/** How work goes in a project, and saying it in words. */
import type { Schemas } from "@/api/client";
import { count, plural } from "@/lib/format";
import type { Modality } from "@/ui";

export type Workflow = Required<Schemas["Workflow"]>;

/** What a new project starts with. Two opinions that differ a lot go to a reviewer by themselves. */
export const NEW_WORKFLOW: Workflow = {
  labels_per_item: 1,
  review_percent: 10,
  min_agreement: 0.5,
  ask_more: 0,
  gold_percent: 0,
  lease_minutes: 60,
  allow_skip: true,
  blind_percent: 0,
  object_goal: 0.9,
  blind_review: false,
  shown_fields: [],
  answers_from_tags: {},
  limits: {},
  names: {},
  blocks: {},
  talk: null,
};

/** The settings of a project. The server always sends all of them. */
export const workflowOf = (project: { workflow: Schemas["Workflow"] }): Workflow => ({
  ...NEW_WORKFLOW,
  min_agreement: null,
  ...project.workflow,
});

const NOUNS: Record<Modality, [one: string, many: string]> = {
  image: ["image", "images"],
  video: ["video", "videos"],
  audio: ["recording", "recordings"],
  text: ["text", "texts"],
  document: ["document", "documents"],
  chat: ["chat", "chats"],
  pointcloud: ["point cloud", "point clouds"],
  series: ["time series", "time series"],
  volume: ["medical image", "medical images"],
};

/** "pointcloud" → point cloud */
export const nounOf = (modality: Modality): string => NOUNS[modality][0];

/** 1204, "image" → 1,204 images */
export const items = (n: number, modality: Modality): string => plural(n, ...NOUNS[modality]);

/** How fast a project goes, which is less than one a day in a small one. */
export function paceInWords(perDay: number): string {
  if (perDay >= 1.5) return `About ${count(perDay)} are finished on a day with work`;
  const days = Math.round(1 / perDay);
  return `About one is finished ${days > 1 ? `in ${days} days` : "on a day"} with work`;
}

/** 2, "image" → images */
export const things = (n: number, modality: Modality): string => NOUNS[modality][n === 1 ? 0 : 1];

/** The name of the data, with a number when something has it already. */
export function freeName(name: string, taken: string[]): string {
  if (!name || !taken.includes(name)) return name;
  let n = 2;
  while (taken.includes(`${name} ${n}`)) n++;
  return `${name} ${n}`;
}

/** What will happen, in words, with how much work that is. */
export function planInWords(
  total: number,
  modality: Modality,
  { labels_per_item: people, review_percent: share }: Workflow,
): { sentence: string; work: string } {
  const each = total === 1 ? "" : "each ";
  const labeled = `${each}labeled by ${people === 1 ? "one person" : `${count(people)} people`}`;
  const reviewed =
    share === 0
      ? "not reviewed"
      : share === 100
        ? `${total === 1 ? "" : "all "}reviewed`
        : `${share}% of them reviewed`;
  const reviews = Math.round((total * share) / 100);
  const review = reviews && `${share < 100 ? "about " : ""}${plural(reviews, "review")}`;
  return {
    sentence: `${items(total, modality)}, ${labeled}, ${reviewed}.`,
    work: [plural(total * people, "task to label", "tasks to label"), review]
      .filter(Boolean)
      .join(" and "),
  };
}

/** What happens to each item on its way, for the page where that is set. */
export function wayInWords(
  {
    labels_per_item: people,
    review_percent: share,
    min_agreement: least,
    ask_more,
    talk,
  }: Workflow,
  modality: Modality,
): string {
  const [one] = NOUNS[modality];
  const labeled = talk
    ? "One person holds each conversation"
    : `${people === 1 ? "One person labels" : `${count(people)} people label`} each ${one}`;
  const parted = people > 1 && least !== null;
  const disputed = `${labeled}. Where they agree less than ${Math.round((least ?? 0) * 100)}%,`;
  const more = ask_more === 1 ? "one more is asked" : `${count(ask_more)} more are asked`;
  if (share === 100)
    return parted && ask_more
      ? `${disputed} ${more}. A reviewer checks all of them.`
      : `${labeled}, and a reviewer checks all of them.`;
  if (!parted) {
    return share
      ? `${labeled}. A reviewer checks ${share}% of them, picked at random. The rest is finished at once.`
      : `${labeled}. Then it is finished, and nobody reviews it.`;
  }
  const checked = ask_more
    ? `${disputed} ${more}, and if that does not settle it, a reviewer decides`
    : `${disputed} a reviewer decides`;
  if (!share) return `${checked}. The rest is finished at once.`;
  return ask_more
    ? `${checked}. A reviewer also checks ${share}% of the others. The rest is finished at once.`
    : `${checked}, and checks ${share}% of the others as well. The rest is finished at once.`;
}
