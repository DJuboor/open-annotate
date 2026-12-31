import { useCanInProject, useProject } from "@/shell/project";
import { LinkTabs } from "@/ui";

/** Labels leave and enter a project on the same page. */
export function ExchangeTabs() {
  const at = `/projects/${useProject().id}/export`;
  const canExport = useCanInProject("labels.export");
  const canImport = useCanInProject("project.manage");
  if (!canExport || !canImport) return null;
  return (
    <LinkTabs
      tabs={[
        { to: at, label: "Export", end: true },
        { to: `${at}/import`, label: "Import labels" },
      ]}
    />
  );
}
