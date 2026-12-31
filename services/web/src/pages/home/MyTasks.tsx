import { type ReactNode, useState } from "react";
import { Link } from "react-router";
import { useStore } from "zustand";
import type { Schemas } from "@/api/client";
import { waiting } from "@/editor/later";
import { tasksAt } from "@/pages/projects/parts";
import { Ago, Button, Cover, type ItemLook, Section } from "@/ui";
import { Dots } from "./Rows";

export type Held = Schemas["HeldTask"];
const FEW = 6;

export const taskAt = (task: Held): string => `/tasks/${task.task_id}?stage=${task.stage}&queue`;

/** What somebody still has to do. What they finished without a connection is not. */
export function useOpen(tasks: Held[]): Held[] {
  const unsent = useStore(waiting);
  return tasks.filter((t) => !unsent.has(t.task_id));
}

/**
 * What came back from a reviewer and answers to questions, with their words, and what is begun.
 *
 * @param replace For the page at the end of a queue: going back must not lead to it, because it
 *   would hand out the next task.
 */
export function MyTasks({
  tasks,
  answers = [],
  replace,
}: {
  tasks: Held[];
  answers?: Schemas["Answered"][];
  replace?: boolean;
}) {
  return (
    <>
      <Tasks title="Sent back to you" tasks={tasks.filter((t) => t.returned)} replace={replace} />
      <Few title="Answers to your questions" of={answers}>
        {(answer) => (
          <Card
            key={answer.task_id}
            to={
              answer.stage
                ? `/tasks/${answer.task_id}?stage=${answer.stage}&comments`
                : tasksAt(answer.project_id, { task: answer.task_id })
            }
            look={answer}
            title={answer.answer}
            note={
              <Dots>
                {[
                  <>
                    {answer.answered_by?.name ?? "Somebody"} answered{" "}
                    <Ago value={answer.answered_at} />
                  </>,
                  answer.project_name,
                  answer.item_key,
                ]}
              </Dots>
            }
          />
        )}
      </Few>
      <Tasks title="Started" tasks={tasks.filter((t) => !t.returned)} replace={replace} />
    </>
  );
}

const Tasks = ({ title, tasks, replace }: { title: string; tasks: Held[]; replace?: boolean }) => (
  <Few title={title} of={tasks}>
    {(task) => (
      <Card
        key={`${task.task_id} ${task.stage}`}
        to={taskAt(task)}
        replace={replace}
        look={task}
        title={titleOf(task)}
        note={<NoteOf task={task} />}
      />
    )}
  </Few>
);

function Few<T>({
  title,
  of,
  children,
}: {
  title: string;
  of: T[];
  children: (one: T) => ReactNode;
}) {
  const [all, setAll] = useState(false);
  if (!of.length) return null;
  return (
    <Section
      title={title}
      actions={
        of.length > FEW && (
          <Button size="sm" variant="ghost" onClick={() => setAll(!all)}>
            {all ? "Show fewer" : `Show all ${of.length}`}
          </Button>
        )
      }
    >
      <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(20rem,100%),1fr))] gap-3">
        {(all ? of : of.slice(0, FEW)).map(children)}
      </ul>
    </Section>
  );
}

function Card({
  to,
  replace,
  look,
  title,
  note,
}: {
  to: string;
  replace?: boolean;
  look: ItemLook;
  title: string;
  note: ReactNode;
}) {
  return (
    <li className="relative flex min-w-0 items-center gap-3.5 rounded-md bg-surface p-2.5 pr-4 shadow-card transition-shadow hover:shadow-pop">
      <Cover looks={[look]} room={1} className="h-16 w-20 rounded-sm" />
      <div className="min-w-0 flex-1">
        <Link
          to={to}
          replace={replace}
          className="line-clamp-2 font-[600] text-body [overflow-wrap:anywhere] after:absolute after:inset-0 after:rounded-md"
        >
          {title}
        </Link>
        <p className="truncate text-ink-3 text-small">{note}</p>
      </div>
    </li>
  );
}

/** The words of the reviewer are what somebody needs to know. */
export const titleOf = (task: Held): string =>
  task.returned ? task.returned_because || "The reviewer left no words" : task.project_name;

export function NoteOf({ task }: { task: Held }) {
  const when = <Ago key="when" value={task.since} />;
  return (
    <Dots>
      {[
        task.returned && task.project_name,
        task.item_key,
        task.returned ? <>sent back {when}</> : when,
      ]}
    </Dots>
  );
}
