/** Whether the labels of a project can be trusted: what people agree on, who needs help, how good
 *  a model is. Every number leads to the labels behind it. */
import { Lock } from "lucide-react";
import { Navigate, Outlet, useLocation, useSearchParams } from "react-router";
import { useCanInProject, useProject } from "@/shell/project";
import { Empty, LinkTabs, Page } from "@/ui";

export default function Quality() {
  const project = useProject();
  const allowed = useCanInProject("analytics.read");
  const [params] = useSearchParams();
  const { pathname } = useLocation();
  const at = `/projects/${project.id}/quality`;
  // The chosen days stay when somebody goes from people to progress.
  const days = new URLSearchParams(
    ["period", "since", "until"].flatMap((k) => (params.get(k) ? [[k, params.get(k)!]] : [])),
  ).toString();
  const dated = (path: string) => (days ? `${at}/${path}?${days}` : `${at}/${path}`);
  if (!allowed)
    return (
      <Page title="Quality">
        <Empty icon={Lock} title="Your role does not open this page">
          It shows how everybody works. A manager of the project can give you access.
        </Empty>
      </Page>
    );
  // One person holds each conversation, so nobody can agree with them or know their answers.
  const { talk } = project.workflow;
  if (talk && pathname === at) return <Navigate to={`${at}/preferred`} replace />;
  const compares = project.label_schema.questions?.some(
    (q) => q.type === "preference" || q.type === "ranking",
  );
  return (
    <Page
      title="Quality"
      tabs={
        <LinkTabs
          tabs={[
            !talk && { to: at, label: "Agreement", end: true },
            (talk || compares) && { to: `${at}/preferred`, label: "Preferred model" },
            { to: dated("people"), label: "People" },
            { to: dated("progress"), label: "Progress" },
            !talk && { to: `${at}/gold`, label: "Gold tasks" },
            !talk && { to: `${at}/model`, label: "Model" },
          ].filter((t) => !!t)}
        />
      }
    >
      <Outlet />
    </Page>
  );
}
