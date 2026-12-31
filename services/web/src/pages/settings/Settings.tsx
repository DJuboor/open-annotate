/**
 * The settings of an organization: the list of sections stays at the left, and the open one is
 * beside it. On a phone the list is a page of its own, and a section opens as the next.
 */
import { ChevronRight, Lock } from "lucide-react";
import { Link, Navigate, NavLink, Outlet, useLocation, useMatch } from "react-router";
import { cn } from "@/lib/cn";
import { DOCKED, useMedia } from "@/lib/media";
import { useOrg } from "@/shell/me";
import { Empty, Page, Panel } from "@/ui";
import { openTo, type State, useStates } from "./sections";

type Groups = ReturnType<typeof openTo>;
type States = ReturnType<typeof useStates>;

export default function Settings() {
  const { permissions } = useOrg();
  const { pathname } = useLocation();
  const isPhone = useMedia(DOCKED);
  const states = useStates();
  // Connecting a bucket goes step by step and has the whole page.
  const isNew = !!useMatch("/settings/storage/new");
  const groups = openTo(permissions);
  const sections = groups.flatMap((g) => g.sections);
  const wanted = pathname.split("/")[2];
  const isOpen = sections.some((s) => s.id === wanted);

  if (!wanted && !isPhone && sections[0]) {
    return <Navigate to={`/settings/${sections[0].id}`} replace />;
  }
  const page = isOpen ? (
    <Outlet />
  ) : (
    <Page title="Settings">
      <Empty icon={Lock} title="Your role does not open this page">
        An owner or admin of the organization can give you a role that does.
      </Empty>
    </Page>
  );
  if (isNew || !sections.length) return page;
  if (isPhone) return wanted ? page : <SectionPage groups={groups} states={states} />;
  return (
    <div className="grid min-h-full grid-cols-[14.5rem_minmax(0,1fr)]">
      <nav
        aria-label="Settings"
        className="sticky top-0 max-h-[calc(100dvh-1.25rem)] self-start overflow-y-auto pt-8 pb-8 pl-5"
      >
        <p className="px-3 font-[640] text-heading">Settings</p>
        {groups.map((group) => (
          <section key={group.name} className="mt-5">
            <h2 className="px-3 pb-1 text-caption text-ink-3">{group.name}</h2>
            {group.sections.map((s) => (
              <NavLink
                key={s.id}
                to={`/settings/${s.id}`}
                className={({ isActive }) =>
                  cn(
                    "flex h-9 items-center gap-2.5 rounded-sm px-3 font-[560] text-small transition-colors pointer-coarse:h-11",
                    isActive
                      ? "bg-accent-soft text-accent-ink"
                      : "text-ink-2 hover:bg-hover hover:text-ink",
                  )
                }
              >
                <s.icon className="size-4 shrink-0" aria-hidden />
                <span className="shrink-0">{s.name}</span>
                <Short state={states[s.id]} />
              </NavLink>
            ))}
          </section>
        ))}
      </nav>
      <div className="min-w-0">{page}</div>
    </div>
  );
}

const DOTS = { warn: "bg-warn", bad: "bg-bad" };
const TONES = { warn: "text-warn", bad: "text-bad" };

function Short({ state }: { state?: State }) {
  if (!state) return null;
  return (
    <span className="ml-auto flex min-w-0 items-center gap-1.5 font-[480] text-caption">
      {state.tone && (
        <span title={state.text} className={cn("size-2 shrink-0 rounded-full", DOTS[state.tone])}>
          <span className="sr-only">{state.text}</span>
        </span>
      )}
      <span className="num truncate opacity-80">{state.short}</span>
    </span>
  );
}

function SectionPage({ groups, states }: { groups: Groups; states: States }) {
  return (
    <Page title="Settings">
      <nav aria-label="Settings" className="space-y-6">
        {groups.map((group) => (
          <section key={group.name}>
            <h2 className="mb-2 px-1 font-[560] text-ink-3 text-small">{group.name}</h2>
            <Panel>
              {group.sections.map((s) => {
                const state = states[s.id];
                return (
                  <Link
                    key={s.id}
                    to={`/settings/${s.id}`}
                    viewTransition
                    className="flex min-h-16 items-center gap-3.5 px-4 py-2.5 active:bg-pressed"
                  >
                    <s.icon className="size-5 shrink-0 text-ink-3" aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="block font-[580] text-body">{s.name}</span>
                      <span
                        className={cn(
                          "block truncate text-small",
                          state?.tone ? TONES[state.tone] : "text-ink-3",
                        )}
                      >
                        {state?.text ?? "\u00a0"}
                      </span>
                    </span>
                    <ChevronRight className="size-4.5 shrink-0 text-ink-4" aria-hidden />
                  </Link>
                );
              })}
            </Panel>
          </section>
        ))}
      </nav>
    </Page>
  );
}
