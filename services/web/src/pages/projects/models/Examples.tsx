/** Compared items the model would finish at the handle: what it got wrong, and what right. */
import { Link } from "react-router";
import { percent } from "@/lib/format";
import { DOCKED, useMedia } from "@/lib/media";
import { useProject } from "@/shell/project";
import { ButtonLink, Section, Thumb } from "@/ui";
import { type FirstPass, nextTo, sure } from "./words";

type Example = FirstPass["examples"][number];
const ROOM = 6;

export function Examples({ found, threshold }: { found: FirstPass; threshold: number }) {
  const wrong = nextTo(found.examples, threshold, false);
  const right = nextTo(found.examples, threshold, true);
  if (!wrong.length && !right.length) return null;
  const at = found.points.find((p) => p.threshold === threshold);
  const share = at && at.agreed / at.compared;
  return (
    <>
      {wrong.length > 0 ? (
        <Row
          title={`Wrong at this setting${share === undefined ? "" : `: ${percent(1 - share)}`}`}
          description="People said something else. Sometimes they were the ones who were wrong, so open some."
          examples={wrong}
          origin={found.origin}
          show="wrong"
        />
      ) : (
        <Section title="Nothing it is this sure of was wrong">
          <p className="text-body text-ink-2">
            Drag the handle to the right to see where it starts to make mistakes.
          </p>
        </Section>
      )}
      {right.length > 0 && (
        <Row
          title={`Right at this setting${share === undefined ? "" : `: ${percent(share)}`}`}
          examples={right}
          origin={found.origin}
          show="right"
        />
      )}
    </>
  );
}

function Row({
  title,
  description,
  examples,
  origin,
  show,
}: {
  title: string;
  description?: string;
  examples: Example[];
  origin: string;
  show: "right" | "wrong";
}) {
  const isSmall = useMedia(DOCKED);
  return (
    <Section
      title={title}
      description={description}
      actions={
        <ButtonLink
          size="sm"
          variant="ghost"
          className="-mr-3 max-sm:-ml-3"
          to={{ search: `?${new URLSearchParams({ origin, look: show })}` }}
        >
          Look through them
        </ButtonLink>
      }
    >
      <ul className="max-md:scroll-x max-md:-mx-4 grid grid-cols-3 gap-x-4 gap-y-6 max-md:flex max-md:px-4 lg:grid-cols-6">
        {examples.slice(0, isSmall ? 12 : ROOM).map((e) => (
          <Tile key={e.task.id} example={e} origin={origin} />
        ))}
      </ul>
    </Section>
  );
}

function Tile({ example, origin }: { example: Example; origin: string }) {
  const project = useProject();
  const { task, answers, sureness, is_right } = example;
  const [first] = answers;
  const more = answers.length - 1;
  return (
    <li className="min-w-0 max-md:w-40 max-md:shrink-0">
      <Link
        to={`/tasks/${task.id}?${new URLSearchParams({ compare: origin })}`}
        title={task.item_key}
        className="group block rounded-md"
      >
        <Thumb
          item={{ ...task, modality: project.modality }}
          className="aspect-4/3 w-full rounded-md transition-[scale,box-shadow] duration-250 group-hover:scale-[1.015] group-hover:shadow-pop"
        />
        <span className="mt-2.5 block text-small">
          {is_right ? (
            <span className="block truncate font-[600] text-body">{first?.people}</span>
          ) : (
            <>
              <span className="block truncate font-[600] text-body">
                {first?.model ?? "No answer"}
              </span>
              <span className="block truncate text-ink-2">
                People said <span className="font-[600]">{first?.people ?? "nothing"}</span>
              </span>
            </>
          )}
          <span className="num block truncate text-ink-3">
            {sure(sureness)} sure
            {more > 0 && `, ${more} more ${more === 1 ? "question" : "questions"}`}
          </span>
        </span>
      </Link>
    </li>
  );
}
