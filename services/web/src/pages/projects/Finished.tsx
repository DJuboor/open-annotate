/** What somebody finished in a project, or in all of them, the last first, to look at it again or to correct it. */
import { Link, useParams } from "react-router";
import { api } from "@/api/client";
import { finishedAt } from "@/editor/EditorPage";
import { useOrg } from "@/shell/me";
import {
  Ago,
  Button,
  Cover,
  Empty,
  ItemName,
  LoadError,
  Page,
  Section,
  Skeleton,
  Waiting,
} from "@/ui";

const TILES = "grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-[repeat(auto-fill,minmax(13rem,1fr))]";
const DID = { submit: "Submitted", skip: "Skipped", accept: "Accepted" };

export default function Finished() {
  const { projectId } = useParams();
  const org = useOrg();
  const where = projectId ? { project_id: projectId } : { org_id: org.id };
  const tasks = api.useInfiniteQuery(
    "get",
    "/me/finished",
    { params: { query: { ...where, limit: 50 } } },
    {
      staleTime: 0,
      pageParamName: "after",
      initialPageParam: null as string | null,
      getNextPageParam: (last) => last.next,
    },
  );
  const found = tasks.data?.pages.flatMap((p) => p.items);
  return (
    <Page
      title="What you finished"
      description={!projectId && "Open one to look at it or to correct it."}
    >
      {tasks.error && !found ? (
        <LoadError error={tasks.error} retry={() => void tasks.refetch()} />
      ) : !found ? (
        <Waiting>
          <div className={TILES}>
            {Array.from({ length: 12 }, (_, i) => (
              <Skeleton key={i} className="aspect-4/3 h-auto rounded-md" />
            ))}
          </div>
        </Waiting>
      ) : found.length === 0 ? (
        <Empty title="You have not finished anything here yet">
          What you submit appears here, so that you can look at it again and correct it.
        </Empty>
      ) : (
        <Section
          title={projectId && "What you finished"}
          description={projectId && "Open one to look at it or to correct it."}
        >
          <ul className={TILES}>
            {found.map((task) => (
              <li key={task.id} className="group relative min-w-0">
                <Cover
                  looks={[task]}
                  room={1}
                  className="aspect-4/3 w-full rounded-md transition-shadow group-hover:shadow-pop"
                />
                <Link
                  to={finishedAt(task)}
                  className="mt-2 block font-[580] text-small after:absolute after:inset-0 after:rounded-md"
                >
                  <ItemName name={task.item_key} />
                </Link>
                <p className="truncate text-caption text-ink-3">
                  {DID[task.action]} <Ago value={task.finished_at} />
                  {task.review && (task.review === "open" ? " · in review" : " · reviewed")}
                  {!projectId && ` · ${task.project_name}`}
                </p>
              </li>
            ))}
          </ul>
          {tasks.hasNextPage && (
            <Button
              className="mt-8"
              loading={tasks.isFetchingNextPage}
              onClick={() => void tasks.fetchNextPage()}
            >
              Show more
            </Button>
          )}
        </Section>
      )}
    </Page>
  );
}
