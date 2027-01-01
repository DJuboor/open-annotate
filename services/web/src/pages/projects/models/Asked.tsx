/** How a language model is asked about a chat, and what it cannot be asked about. */
import type { Schemas } from "@/api/client";
import { count, plural } from "@/lib/format";
import { useProject } from "@/shell/project";
import { Notice } from "@/ui";

type Model = Schemas["ProjectModel"];
type Media = Schemas["Media"];

/** Before a run: how often each item is sent, which the price counts. */
export function Requests({ model }: { model: Model }) {
  const { questions = [] } = useProject().label_schema;
  const often = model.requests_per_item;
  if (!often || often <= 1) return null;
  const why = [
    questions.some((q) => q.type === "preference" || q.type === "ranking") &&
      "responses are compared in both orders",
    questions.some((q) => q.scope === "criterion")
      ? "each criterion is asked by itself"
      : questions.some((q) => q.weight != null) &&
        "each criterion with a weight is asked by itself",
  ].filter(Boolean);
  const times = often === 2 ? "twice" : `${Number(often.toFixed(1))} times`;
  return `Each item is sent ${times}, because ${why.join(", and ")}. `;
}

/** How many chats hold something that a model cannot take. */
export const leftOut = (model: Model, media: Media): number =>
  model.requests_per_item ? (model.sees_pictures ? 0 : media.pictures) + media.others : 0;

/** Before a run: these are not sent, and people get them. */
export function LeftOut({ model, media }: { model: Model; media: Media }) {
  const all = leftOut(model, media);
  if (!all) return null;
  const reasons = [
    !model.sees_pictures &&
      media.pictures > 0 &&
      `${count(media.pictures)} with pictures, which this model cannot see`,
    media.others > 0 &&
      `${count(media.others)} with videos, sounds or files, which cannot be sent to a model`,
  ].filter(Boolean);
  return (
    <Notice tone="warn" title={`${plural(all, "chat is", "chats are")} left to people`}>
      It is not asked about {reasons.join(", and ")}.
    </Notice>
  );
}
