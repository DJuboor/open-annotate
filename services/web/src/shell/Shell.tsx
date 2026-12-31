/**
 * The frame around every page except the editors. On a wide screen it is a rail at the left and the
 * page as one large sheet next to it. On a phone the page fills the screen and the same places are
 * in a dock at the lower edge, where the thumb is.
 */
import {
  BookMarked,
  ChartColumn,
  Database,
  Ellipsis,
  FolderKanban,
  House,
  Keyboard,
  Lock,
  LogOut,
  type LucideIcon,
  Monitor,
  Moon,
  Plus,
  Search,
  Settings,
  Sun,
  UserRound,
  Users,
} from "lucide-react";
import { type ReactNode, Suspense, useEffect, useRef, useState } from "react";
import { NavLink, Outlet, useLocation, useNavigate } from "react-router";
import { api, http, queries } from "@/api/client";
import { cn } from "@/lib/cn";
import { useShortcuts } from "@/lib/shortcuts";
import { type Theme, useTheme } from "@/lib/theme";
import { withNext } from "@/pages/auth/SignInForm";
import { Avatar, Dialog, Logo, Menu, type MenuEntry, Segmented, Tooltip } from "@/ui";
import { Activity, ReadAgain } from "./Activity";
import { CommandPalette, openPalette } from "./CommandPalette";
import { switchOrg, useCan, useMe, useOrg } from "./me";
import { ShortcutHelp, showShortcuts } from "./ShortcutHelp";

export function Shell() {
  const { pathname } = useLocation();
  const main = useRef<HTMLElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new page starts at its top
  useEffect(() => {
    main.current?.scrollTo(0, 0);
  }, [pathname]);
  const go = useNavigate();
  useShortcuts([
    { keys: "alt+1", label: "Home", group: "Go to", run: () => go("/") },
    { keys: "alt+2", label: "Projects", group: "Go to", run: () => go("/projects") },
    { keys: "alt+3", label: "Datasets", group: "Go to", run: () => go("/datasets") },
  ]);
  return (
    <div className="flex h-dvh bg-ground max-md:bg-canvas print:block print:h-auto">
      <Rail />
      <div className="flex min-w-0 flex-1 md:py-2.5 md:pr-2.5 print:block print:p-0">
        <main
          ref={main}
          data-scroll
          className="relative min-w-0 flex-1 overflow-auto bg-canvas max-md:pt-[env(safe-area-inset-top)] max-md:scroll-pb-28 max-md:pb-[calc(5.5rem+env(safe-area-inset-bottom))] md:rounded-lg md:shadow-card print:overflow-visible print:rounded-none print:p-0 print:shadow-none"
        >
          <Suspense>
            <Outlet />
          </Suspense>
        </main>
      </div>
      {/* What scrolls below the dock fades out. What floats above it stands in front of this. */}
      <div
        aria-hidden
        className="pointer-events-none fixed inset-x-0 bottom-0 z-5 h-[calc(8.5rem+env(safe-area-inset-bottom))] bg-linear-to-t from-55% from-canvas to-transparent md:hidden print:hidden"
      />
      <Dock />
      <CommandPalette />
      <ShortcutHelp />
      <ReadAgain />
    </div>
  );
}

interface Place {
  to: string;
  icon: LucideIcon;
  label: string;
}

/** Where somebody may go, the most used places first. */
function usePlaces(): { places: Place[]; settings: Place | false } {
  const read = useCan("data.read");
  const reports = useCan("analytics.read");
  const admin = [
    useCan("org.manage"),
    useCan("members.manage"),
    useCan("keys.manage"),
    useCan("integrations.manage"),
    useCan("audit.read"),
  ].some(Boolean);
  const places: (Place | false)[] = [
    { to: "/", icon: House, label: "Home" },
    { to: "/projects", icon: FolderKanban, label: "Projects" },
    read && { to: "/datasets", icon: Database, label: "Datasets" },
    read && { to: "/schemas", icon: BookMarked, label: "Schemas" },
    reports && { to: "/reports", icon: ChartColumn, label: "Reports" },
    { to: "/members", icon: Users, label: "Members" },
  ];
  return {
    places: places.filter((p): p is Place => !!p),
    settings: admin && { to: "/settings", icon: Settings, label: "Settings" },
  };
}

// --- The rail of a wide screen

function Rail() {
  const { places, settings } = usePlaces();
  return (
    <header className="flex w-21 shrink-0 flex-col items-center py-3 [view-transition-name:rail] max-md:hidden print:hidden">
      <OrgMenu />
      <nav
        aria-label="Main"
        className="scroll-x mt-3 flex min-h-0 w-full flex-1 flex-col items-center gap-1 overflow-y-auto py-0.5"
      >
        {places.map((place) => (
          <RailLink key={place.to} {...place} />
        ))}
      </nav>
      <div className="flex w-full flex-col items-center gap-1 pt-2">
        <Activity side="right" />
        <Tooltip content="Search and go to" keys="mod+k" side="right">
          <button type="button" onClick={openPalette} className={RAIL}>
            <Mark icon={Search} />
            Search
          </button>
        </Tooltip>
        {settings && <RailLink {...settings} />}
        <AccountMenu />
      </div>
    </header>
  );
}

const RAIL =
  "group flex w-19 shrink-0 flex-col items-center gap-0.5 rounded-sm py-1 font-[540] text-ink-3 text-micro transition-colors hover:text-ink";

/** The icon in its pill, which fills with color where somebody is. */
function Mark({ icon: Icon, active }: { icon: LucideIcon; active?: boolean }) {
  return (
    <span
      className={cn(
        "grid h-7.5 w-13 place-items-center rounded-full transition-colors",
        active ? "bg-accent-soft text-accent-ink" : "group-hover:bg-hover",
      )}
    >
      <Icon className="size-5" aria-hidden />
    </span>
  );
}

function RailLink({ to, icon, label }: Place) {
  return (
    <NavLink
      to={to}
      end={to === "/"}
      viewTransition
      className={({ isActive }) => cn(RAIL, isActive && "text-accent-ink hover:text-accent-ink")}
    >
      {({ isActive }) => (
        <>
          <Mark icon={icon} active={isActive} />
          {label}
        </>
      )}
    </NavLink>
  );
}

/** The organizations somebody belongs to. */
function useOrgItems(): MenuEntry[] {
  const { organizations, locked_organizations = [], account_locked } = useMe();
  const org = useOrg();
  const go = useNavigate();
  return [
    { heading: "Organizations" },
    ...organizations.map((o) => ({
      label: o.name,
      checked: o.id === org.id,
      onSelect: () => {
        switchOrg(o.id);
        go("/");
      },
    })),
    ...locked_organizations.map(({ name, needs, sign_in_url }) => ({
      label: name,
      icon: Lock,
      disabled: needs === "sso" && !sign_in_url,
      onSelect: () =>
        sign_in_url ? window.location.assign(withNext(sign_in_url, "/")) : go("/account"),
    })),
    // Single sign-on opens one organization and starts none.
    !account_locked && "line",
    !account_locked && {
      label: "New organization",
      icon: Plus,
      onSelect: () => go("/new-organization"),
    },
  ];
}

function OrgMenu() {
  const org = useOrg();
  return (
    <Menu
      align="start"
      side="right"
      items={useOrgItems()}
      trigger={
        <button
          type="button"
          aria-label={`${org.name}, choose an organization`}
          className="grid size-12 place-items-center rounded-md transition-colors hover:bg-hover data-[state=open]:bg-pressed"
        >
          <Logo className="size-7" />
        </button>
      }
    />
  );
}

function useSignOut(): () => Promise<void> {
  const go = useNavigate();
  return async () => {
    await http.POST("/auth/logout").catch(() => {});
    queries.clear();
    go("/sign-in");
  };
}

function useVersion(): string | undefined {
  const forever = { staleTime: Number.POSITIVE_INFINITY };
  return api.useQuery("get", "/auth/status", {}, forever).data?.version;
}

const THEMES: { value: Theme; label: string; icon: LucideIcon }[] = [
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
  { value: "system", label: "Same as the system", icon: Monitor },
];

function AccountMenu() {
  const me = useMe();
  const go = useNavigate();
  const { theme, setTheme } = useTheme();
  const version = useVersion();
  const signOut = useSignOut();
  return (
    <Menu
      side="right"
      align="end"
      trigger={
        <button
          type="button"
          aria-label={`${me.name}, account and theme`}
          className="mt-1.5 rounded-full transition-[scale] hover:scale-105 active:scale-95"
        >
          <Avatar name={me.name} size="lg" />
        </button>
      }
      items={[
        { heading: me.email },
        { label: "Your account", icon: UserRound, onSelect: () => go("/account") },
        { label: "Keyboard shortcuts", icon: Keyboard, keys: "?", onSelect: showShortcuts },
        "line",
        { heading: "Theme" },
        ...THEMES.map((t) => ({
          label: t.label,
          icon: t.icon,
          checked: theme === t.value,
          onSelect: () => setTheme(t.value),
        })),
        "line",
        { label: "Sign out", icon: LogOut, onSelect: signOut },
        !!version && { heading: `OpenAnnotate ${version}` },
      ]}
    />
  );
}

// --- The dock of a phone

const DOCK =
  "flex h-13 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-full font-[560] text-micro text-ink-3 transition-colors";

function Dock() {
  const { places, settings } = usePlaces();
  const [more, setMore] = useState(false);
  const { pathname } = useLocation();
  // biome-ignore lint/correctness/useExhaustiveDependencies: it closes when somebody has chosen
  useEffect(() => setMore(false), [pathname]);
  const first = places.slice(0, 3);
  const rest = [...places.slice(3), ...(settings ? [settings] : [])];
  const inRest = rest.some((p) => pathname.startsWith(p.to));
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-0 z-20 flex items-center gap-2 px-3 pb-safe [view-transition-name:dock] md:hidden print:hidden">
      <nav
        aria-label="Main"
        className="pointer-events-auto flex h-15 min-w-0 flex-1 items-center rounded-full bg-raised p-1 shadow-pop"
      >
        {first.map(({ to, icon: Icon, label }) => (
          <NavLink
            key={to}
            to={to}
            end={to === "/"}
            viewTransition
            className={({ isActive }) =>
              cn(DOCK, isActive && !more && "bg-accent-soft text-accent-ink")
            }
          >
            <Icon className="size-5" aria-hidden />
            {label}
          </NavLink>
        ))}
        <button
          type="button"
          onClick={() => setMore(true)}
          className={cn(DOCK, (more || inRest) && "bg-accent-soft text-accent-ink")}
        >
          <Ellipsis className="size-5" aria-hidden />
          More
        </button>
      </nav>
      <Activity side="top" round />
      <button
        type="button"
        aria-label="Search and go to"
        onClick={openPalette}
        className="pointer-events-auto grid size-15 shrink-0 place-items-center rounded-full bg-raised text-ink-2 shadow-pop active:bg-pressed"
      >
        <Search className="size-5.5" aria-hidden />
      </button>
      <More open={more} onClose={() => setMore(false)} places={rest} />
    </div>
  );
}

/** Everything of the rail that has no room in the dock. */
function More({ open, onClose, places }: { open: boolean; onClose: () => void; places: Place[] }) {
  const me = useMe();
  const org = useOrg();
  const go = useNavigate();
  const { theme, setTheme } = useTheme();
  const signOut = useSignOut();
  const version = useVersion();
  const orgs = useOrgItems();
  const visit = (to: string) => () => {
    onClose();
    go(to);
  };
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()} title={org.name}>
      <div className="-mx-2 pb-4">
        {places.map(({ to, icon, label }) => (
          <MoreRow key={to} icon={icon} onClick={visit(to)}>
            {label}
          </MoreRow>
        ))}
        <MoreRow icon={UserRound} onClick={visit("/account")}>
          Your account
        </MoreRow>
        {orgs.map(
          (item) =>
            item &&
            item !== "line" &&
            "label" in item &&
            !item.checked && (
              <MoreRow
                key={String(item.label)}
                icon={item.icon ?? Users}
                onClick={() => {
                  onClose();
                  item.onSelect?.();
                }}
              >
                {item.icon ? item.label : <>Go to {item.label}</>}
              </MoreRow>
            ),
        )}
        <MoreRow icon={LogOut} onClick={signOut}>
          Sign out
        </MoreRow>
        <div className="mt-4 px-2">
          <Segmented
            aria-label="Theme"
            className="w-full"
            value={theme}
            onChange={setTheme}
            options={THEMES.map((t) => ({
              value: t.value,
              label: (
                <>
                  <t.icon aria-hidden />
                  {t.value === "system" ? "System" : t.label}
                </>
              ),
            }))}
          />
          <p className="mt-4 text-caption text-ink-3">
            {me.email}
            {version && ` · OpenAnnotate ${version}`}
          </p>
        </div>
      </div>
    </Dialog>
  );
}

function MoreRow({
  icon: Icon,
  onClick,
  children,
}: {
  icon: LucideIcon;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-12 w-full items-center gap-3.5 rounded-sm px-2 text-left font-[540] text-body active:bg-pressed"
    >
      <Icon className="size-5 text-ink-3" aria-hidden />
      <span className="min-w-0 flex-1 truncate">{children}</span>
    </button>
  );
}
