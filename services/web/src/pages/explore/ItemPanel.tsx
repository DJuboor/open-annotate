/** One item of a map: what it looks like, what people said about it, and what else is like it. */
import { Expand, Eye, PencilLine, ShieldCheck, Sparkles } from "lucide-react";
import { useEffect } from "react";
import { workAt } from "@/editor/addresses";
import { useAddress } from "@/lib/address";
import { percent } from "@/lib/format";
import { useCanInProject } from "@/shell/project";
import {
  Avatar,
  Badge,
  Button,
  ButtonLink,
  Skeleton,
  SoundPlayer,
  StateLabel,
  Swatch,
  Thumb,
} from "@/ui";
import { quoted } from "../datasets/words";
import { type MapItem, useKnown } from "./data";
import { PanelHead } from "./Panel";
import type { MapState } from "./state";
import { onlyOn } from "./ways";

export function ItemPanel({
  map,
  onClose,
  onDetails,
}: {
  /** One on which an item is open. */
  map: MapState;
  onClose: () => void;
  onDetails: (item: MapItem) => void;
}) {
  const { items, open: n, aside } = map;
  useKnown(items);
  useEffect(() => {
    if (n !== null) items.need([n]);
  }, [items, n]);
  const item = n === null ? aside : items.at(n);
  if (item === null) {
    return (
      <>
        <PanelHead title="Gone" onClose={onClose} />
        <p className="px-4 pb-5 text-ink-2 text-small">Somebody has deleted this item.</p>
      </>
    );
  }
  return (
    <>
      <PanelHead title={item?.key ?? <Skeleton className="w-40" />} onClose={onClose} />
      <div className="px-4 pb-4">
        {item?.modality === "audio" ? (
          <SoundPlayer recording={item} />
        ) : item ? (
          <Thumb
            item={item}
            className="max-h-80 w-full rounded-sm [&>img]:h-auto [&>img]:max-h-80 [&>img]:w-full"
          />
        ) : (
          <Skeleton className="aspect-4/3 h-auto w-full rounded-sm" />
        )}
        {item?.speech && (
          <p className="mt-3 line-clamp-2 text-pretty text-small">{quoted(item.speech)}</p>
        )}
        {n === null && (
          <p className="mt-3 text-ink-3 text-small">
            It is not on this map. {onlyOn(map.status.way)}
          </p>
        )}
        {item?.task && <Answers task={item.task} />}
        {item && (
          <div className="mt-4 grid grid-cols-2 gap-2">
            {item.task && <OpenTask task={item.task} />}
            {n !== null && (
              <Button icon={Sparkles} onClick={() => map.setLike(item.id)}>
                Find similar
              </Button>
            )}
            <Button icon={Expand} className="last:odd:col-span-2" onClick={() => onDetails(item)}>
              Details
            </Button>
          </div>
        )}
      </div>
    </>
  );
}

function OpenTask({ task }: { task: NonNullable<MapItem["task"]> }) {
  const reviews = useCanInProject("task.review");
  const labels = useCanInProject("task.annotate");
  const group = useAddress().one("doubt");
  if (task.state === "review" && reviews) {
    return (
      <ButtonLink variant="primary" icon={ShieldCheck} to={workAt(task.id, "review", group)}>
        Review
      </ButtonLink>
    );
  }
  const isWork = task.state === "todo" && labels;
  return (
    <ButtonLink
      variant={isWork ? "primary" : "secondary"}
      icon={isWork ? PencilLine : Eye}
      to={isWork ? workAt(task.id, "annotate", group) : `/tasks/${task.id}`}
    >
      {isWork ? "Label" : "Open"}
    </ButtonLink>
  );
}

function Answers({ task }: { task: NonNullable<MapItem["task"]> }) {
  const decided = task.said.filter((s) => s.is_final);
  const votes = task.said.filter((s) => !s.is_final || s.count > 0);
  return (
    <div className="mt-3">
      <p className="flex items-center gap-2 text-small">
        <StateLabel state={task.state} />
        {task.disputed && <Badge tone="need">People differ</Badge>}
        {task.agreement !== null && (
          <span className="num ml-auto text-caption text-ink-3">
            {percent(task.agreement)} agree
          </span>
        )}
      </p>
      {votes.length > 0 && (
        <ul className="mt-2 divide-y divide-line">
          {votes.map((s, i) => (
            <li key={i} className="flex min-h-9 items-center gap-2 py-1.5 text-small">
              {s.color && <Swatch color={s.color} />}
              <span className="min-w-0 flex-1 truncate font-[540]">{s.text}</span>
              {decided.length > 0 && s.is_final && votes.length > 1 && <Badge>Final</Badge>}
              <span className="flex shrink-0" title={s.people.map((p) => p.name).join(", ")}>
                {s.people.slice(0, 4).map((p) => (
                  <span key={p.id} className="-ml-1.5 rounded-full border-2 border-raised">
                    <Avatar name={p.name} size="sm" isOnlyName={p.has_account === false} />
                  </span>
                ))}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
