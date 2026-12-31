/** Go anywhere and do the common things without the mouse. Opens with Cmd or Ctrl K. */
import { Dialog as RadixDialog } from "radix-ui";
import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { create } from "zustand";
import { api } from "@/api/client";
import { useShortcuts } from "@/lib/shortcuts";
import { useTheme } from "@/lib/theme";
import { openTo } from "@/pages/settings/sections";
import { OptionList } from "@/ui";
import { useCan, useOrg } from "./me";
import { showShortcuts } from "./ShortcutHelp";

const usePalette = create<{ open: boolean }>()(() => ({ open: false }));
export const openPalette = (): void => usePalette.setState({ open: true });
const close = () => usePalette.setState({ open: false });

interface Command {
  text: string;
  note?: ReactNode;
  run: () => void;
}

export function CommandPalette() {
  const open = usePalette((s) => s.open);
  useShortcuts([{ keys: "mod+k", label: "Search and go to", inFields: true, run: openPalette }]);
  return (
    <RadixDialog.Root open={open} onOpenChange={(open) => usePalette.setState({ open })}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="fixed inset-0 z-40 animate-fade bg-[oklch(0.14_0.02_212/0.42)] dark:bg-[oklch(0.08_0.015_212/0.7)]" />
        <RadixDialog.Content
          aria-describedby={undefined}
          className="-translate-x-1/2 fixed top-[14vh] left-1/2 z-50 flex max-h-[60vh] w-[min(38rem,calc(100vw-1.5rem))] animate-pop flex-col overflow-hidden rounded-lg bg-raised shadow-dialog outline-none max-sm:top-[max(env(safe-area-inset-top),0.75rem)] max-sm:max-h-[48dvh]"
        >
          <RadixDialog.Title className="sr-only">Search and go to</RadixDialog.Title>
          <Commands />
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}

function Commands() {
  const org = useOrg();
  const go = useNavigate();
  const { setTheme } = useTheme();
  const org_id = org.id;
  const read = useCan("data.read");
  const reports = useCan("analytics.read");
  const projects = api.useQuery("get", "/orgs/{org_id}/projects", { params: { path: { org_id } } });
  const datasets = api.useQuery(
    "get",
    "/orgs/{org_id}/datasets",
    { params: { path: { org_id } } },
    { enabled: read },
  );
  const schemas = api.useQuery(
    "get",
    "/orgs/{org_id}/ontologies",
    { params: { path: { org_id } } },
    { enabled: read },
  );
  const create = useCan("project.create");

  const commands: (Command | false)[] = [
    { text: "Home", run: () => go("/") },
    { text: "Projects", run: () => go("/projects") },
    read && { text: "Datasets", run: () => go("/datasets") },
    read && { text: "Label schemas", run: () => go("/schemas") },
    reports && { text: "Reports", run: () => go("/reports") },
    { text: "Members", run: () => go("/members") },
    create && { text: "New project", run: () => go("/projects/new") },
    ...(projects.data ?? []).map((p) => ({
      text: p.name,
      note: "Project",
      run: () => go(`/projects/${p.id}`),
    })),
    ...(datasets.data ?? []).map((d) => ({
      text: d.name,
      note: "Dataset",
      run: () => go(`/datasets/${d.id}`),
    })),
    ...(schemas.data ?? []).map((s) => ({
      text: s.name,
      note: "Label schema",
      run: () => go(`/schemas/${s.id}`),
    })),
    ...openTo(org.permissions).flatMap(({ sections }) =>
      sections.map((s) => ({
        text: s.name,
        note: "Settings",
        run: () => go(`/settings/${s.id}`),
      })),
    ),
    { text: "Your account", run: () => go("/account") },
    { text: "Use light theme", run: () => setTheme("light") },
    { text: "Use dark theme", run: () => setTheme("dark") },
    { text: "Use the theme of the system", run: () => setTheme("system") },
    { text: "Keyboard shortcuts", run: showShortcuts },
  ];
  const active = commands.filter((c): c is Command => !!c);
  return (
    <OptionList
      placeholder="Search projects, datasets and pages"
      options={active.map((c, i) => ({ value: String(i), text: c.text, note: c.note }))}
      onPick={(i) => {
        close();
        active[Number(i)]?.run();
      }}
    />
  );
}
