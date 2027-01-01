/**
 * Every object that a model found, one class after the other, across all pictures. To judge one
 * takes a moment when its picture need not be opened.
 */
import { ArrowLeft, Check, ChevronDown, ScanSearch } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Navigate } from "react-router";
import { useStore } from "zustand";
import { api, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { count, plural } from "@/lib/format";
import { DOCKED, useMedia } from "@/lib/media";
import { useShortcuts } from "@/lib/shortcuts";
import { type Project, useCanInProject, useProject } from "@/shell/project";
import {
  ButtonLink,
  Empty,
  Heading,
  IconLink,
  LoadError,
  Sheet,
  Skeleton,
  Swatch,
  toast,
  useTitle,
  Waiting,
} from "@/ui";
import { checkable, type ObjectClass } from "./objects/checkable";
import { Finish } from "./objects/Finish";
import { isRightEnough, Measured, Range } from "./objects/Numbers";
import { firstSize, Wall } from "./objects/Wall";
import { leftOf, ObjectsWork } from "./objects/work";

type FoundClass = Schemas["FoundClass"];

export default function Objects() {
  const project = useProject();
  useTitle("Check objects");
  const canCheck = useCanInProject("task.review") && checkable(project).length > 0;
  const { data, error, refetch } = api.useQuery(
    "get",
    "/projects/{project_id}/objects",
    { params: { path: { project_id: project.id } } },
    {
      enabled: canCheck,
      refetchInterval: ({ state }) =>
        !state.data?.computed_at || state.data.refreshing ? 1500 : 20_000,
    },
  );
  if (!canCheck) return <Navigate to={`/projects/${project.id}`} replace />;
  if (error && !data) return <LoadError error={error} retry={refetch} className="pt-40" />;
  if (!data?.computed_at) {
    return (
      <Waiting>
        <Empty icon={ScanSearch} title="Collecting what models found" className="pt-32">
          In a project with very many objects this takes a minute, the first time.
        </Empty>
      </Waiting>
    );
  }
  return <Checking key={project.id} project={project} found={data} />;
}

function Checking({ project, found }: { project: Project; found: Schemas["FoundObjects"] }) {
  const small = useMedia(DOCKED);
  const { one, set } = useAddress();
  const classes = useMemo(() => checkable(project), [project]);
  const counts = useMemo(() => new Map(found.classes.map((c) => [c.class_id, c])), [found]);
  const some = classes.filter((c) => {
    const n = counts.get(c.id);
    return n && n.left + n.right + n.wrong + n.other > 0;
  });
  const [first] = useState(() => some.find((c) => counts.get(c.id)!.left > 0) ?? some[0]);
  const about = some.find((c) => c.id === one("class")) ?? first;
  const [work, setWork] = useState<ObjectsWork | null>(null);
  const classId = about?.id;
  const { finished } = found.finishing;
  // Finishing pictures takes their objects away, and opening them again brings them back.
  // biome-ignore lint/correctness/useExhaustiveDependencies: another width must not start over
  useEffect(() => {
    if (!classId) return;
    const { size, side } = firstSize(small);
    const work = new ObjectsWork(project.id, classId, size, side, (n) =>
      toast(`${plural(n, "object")} did not count: somebody is labeling the picture by now`),
    );
    setWork(work);
    void work.fill();
    return () => work.close();
  }, [project.id, classId, finished]);

  const open = (id: string) => set({ class: id });
  const turn = (step: 1 | -1) => {
    const next = some[some.findIndex((c) => c.id === classId) + step];
    if (next) open(next.id);
  };
  useShortcuts(
    [
      { keys: "]", label: "Next class", group: "Classes", run: () => turn(1) },
      { keys: "[", label: "Previous class", group: "Classes", run: () => turn(-1) },
    ],
    some.length > 1,
  );

  if (!about) return <NothingFound projectId={project.id} />;
  if (!work || work.classId !== about.id) return <Skeleton className="h-full" />;
  const waiting = some.find((c) => c.id !== about.id && counts.get(c.id)!.left > 0);
  const wall = (
    <Wall
      key={about.id}
      work={work}
      about={about}
      classes={classes}
      small={small}
      onward={
        waiting
          ? {
              name: waiting.name,
              left: counts.get(waiting.id)!.left,
              go: () => open(waiting.id),
            }
          : null
      }
    />
  );
  const counting = {
    work,
    counted: counts.get(about.id)!.left,
    countedAt: found.computed_at,
  };
  const list = <ClassList classes={some} counts={counts} found={found} work={work} onOpen={open} />;
  return small ? (
    <Phone project={project} about={about} left={<Left {...counting} />} list={list}>
      {wall}
    </Phone>
  ) : (
    <div className="flex h-full gap-5 px-4 pb-4">
      <Heading className="sr-only">Check objects</Heading>
      <aside className="flex w-72 shrink-0 flex-col overflow-y-auto lg:w-84">{list}</aside>
      {wall}
    </div>
  );
}

/** The whole screen, because a thumb needs large tiles and everything else can wait. */
function Phone({
  project,
  about,
  left,
  list,
  children,
}: {
  project: Project;
  about: ObjectClass;
  left: React.ReactNode;
  list: React.ReactNode;
  children: React.ReactNode;
}) {
  const [choosing, setChoosing] = useState(false);
  return (
    <div className="fixed inset-0 z-25 flex flex-col bg-canvas pt-[env(safe-area-inset-top)]">
      <header className="flex h-14 shrink-0 items-center gap-1 px-2">
        <IconLink icon={ArrowLeft} label="Leave" to={`/projects/${project.id}`} />
        <Heading className="sr-only">Check objects</Heading>
        <button
          type="button"
          onClick={() => setChoosing(true)}
          className="flex h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-2 font-[600]"
        >
          <Swatch color={about.color} className="size-3" />
          <span className="truncate">{about.name}</span>
          {left}
          <ChevronDown aria-hidden className="size-4 shrink-0 text-ink-3" />
        </button>
      </header>
      {children}
      <Sheet open={choosing} onOpenChange={setChoosing} title="Check objects">
        {/* biome-ignore lint/a11y/noStaticElementInteractions: closes it after a choice inside */}
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: the choices are buttons */}
        <div onClick={(e) => (e.target as Element).closest("li button") && setChoosing(false)}>
          {list}
        </div>
      </Sheet>
    </div>
  );
}

/** How many are left of the class that is open. It goes down with every decision. */
function Left({
  work,
  counted,
  countedAt,
}: {
  work: ObjectsWork;
  counted: number;
  countedAt: string | null;
}) {
  const left = leftOf(counted, countedAt, useStore(work.store));
  return left ? (
    <span className="num font-normal text-ink-3">{count(left)}</span>
  ) : (
    <Check className="size-4 text-good" aria-label="Nothing is left" />
  );
}

function ClassList({
  classes,
  counts,
  found,
  work,
  onOpen,
}: {
  classes: readonly ObjectClass[];
  counts: ReadonlyMap<string, FoundClass>;
  found: Schemas["FoundObjects"];
  work: ObjectsWork;
  onOpen: (id: string) => void;
}) {
  return (
    <>
      <div className="mb-4 border-b pb-4">
        <Finish found={found} />
      </div>
      <p className="mb-4 px-3 text-pretty text-caption text-ink-2">
        This page cannot show what is missing. See <b className="font-[600] text-ink">Found</b>.
      </p>
      <p aria-hidden className="flex gap-2 px-3 pb-1 text-caption text-ink-3">
        <span className="flex-1">Class</span>
        <span className="w-15 text-right">Right</span>
        <span className="w-15 text-right">Found</span>
        <span className="w-10 text-right">Left</span>
      </p>
      <ul className="space-y-0.5">
        {classes.map((c) => {
          const is = c.id === work.classId;
          const n = counts.get(c.id)!;
          return (
            <li key={c.id}>
              <button
                type="button"
                aria-current={is || undefined}
                onClick={() => onOpen(c.id)}
                className={cn(
                  "flex h-9 w-full items-center gap-2 rounded-sm px-3 text-left text-small transition-colors pointer-coarse:h-12",
                  is ? "bg-pressed font-[600]" : "text-ink-2 hover:bg-hover",
                )}
              >
                <Swatch color={c.color} />
                <span className="min-w-0 flex-1 truncate">{c.name}</span>
                <Range share={n.precision} good={isRightEnough(n)} />
                <Range share={n.recall} good={n.recall.reaches} />
                <span className="flex w-10 shrink-0 justify-end">
                  {is ? (
                    <Left work={work} counted={n.left} countedAt={found.computed_at} />
                  ) : n.left ? (
                    <span className="num font-normal text-ink-3">{count(n.left)}</span>
                  ) : (
                    <Check className="size-4 text-good" aria-label="Nothing is left" />
                  )}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      <div className="mt-5 border-t pt-4">
        <Measured found={counts.get(work.classId)!} goal={found.goal} />
      </div>
      <p className="mt-5 px-3 pb-2 text-caption text-ink-3">
        <span className="pointer-coarse:hidden">
          Point at one and press a key, or drag over many.{" "}
        </span>
        The least sure come first, and objects of one size together.
      </p>
    </>
  );
}

function NothingFound({ projectId }: { projectId: string }) {
  const canRun = useCanInProject("project.manage");
  return (
    <Empty
      icon={ScanSearch}
      title="No model has found anything to check yet"
      className="pt-32"
      action={
        canRun && (
          <ButtonLink to={`/projects/${projectId}/models`} variant="primary">
            Go to the models
          </ButtonLink>
        )
      }
    >
      When a model has suggested boxes or outlines, they wait here one by one, in the pictures that
      nobody is working on.
    </Empty>
  );
}
