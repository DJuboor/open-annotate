/** Every address of the app. Pages load when somebody first goes there. */
import type { ComponentType } from "react";
import { Outlet, type RouteObject } from "react-router";
import { SignedIn } from "@/shell/me";
import { NotFound, PageError } from "@/shell/PageError";
import { ProjectLayout } from "@/shell/project";
import { Shell } from "@/shell/Shell";

/** A route whose page is the default export of a module. */
const page = (
  path: string,
  load: () => Promise<{ default: ComponentType }>,
  children?: RouteObject[],
): RouteObject => ({
  path,
  lazy: async () => ({ Component: (await load()).default }),
  ...(children && { children }),
});

export const routes: RouteObject[] = [
  {
    errorElement: <PageError />,
    hydrateFallbackElement: <div />, // nothing flashes before the first page is there
    children: [
      page("/sign-in", () => import("@/pages/auth/SignIn")),
      page("/setup", () => import("@/pages/auth/Setup")),
      page("/invite/:token", () => import("@/pages/auth/Invite")),
      page("/reset", () => import("@/pages/auth/Forgot")),
      page("/reset/:token", () => import("@/pages/auth/Reset")),
      page("/email/:token", () => import("@/pages/auth/NewEmail")),
      {
        element: (
          <SignedIn>
            <Outlet />
          </SignedIn>
        ),
        children: [
          {
            element: <Shell />,
            children: [
              {
                errorElement: <PageError />,
                children: [
                  page("/", () => import("@/pages/home/Home")),
                  page("/finished", () => import("@/pages/projects/Finished")),
                  page("/projects", () => import("@/pages/projects/Projects")),
                  page("/projects/import", () => import("@/pages/projects/import/MoveIn")),
                  page("/projects/new", () => import("@/pages/projects/NewProject")),
                  {
                    path: "/projects/:projectId",
                    element: <ProjectLayout />,
                    children: [
                      page("", () => import("@/pages/projects/Overview")),
                      page("tasks", () => import("@/pages/explore/Explore")),
                      page("finished", () => import("@/pages/projects/Finished")),
                      page("models", () => import("@/pages/projects/Models")),
                      page("models/words", () => import("@/pages/projects/Words")),
                      page("models/rest", () => import("@/pages/projects/Rest")),
                      page("objects", () => import("@/pages/projects/Objects")),
                      page("quality", () => import("@/pages/projects/Quality"), [
                        page("", () => import("@/pages/projects/quality/Agreement")),
                        page("preferred", () => import("@/pages/projects/quality/Preferred")),
                        page("people", () => import("@/pages/projects/quality/People")),
                        page("progress", () => import("@/pages/projects/quality/Progress")),
                        page("gold", () => import("@/pages/projects/quality/Gold")),
                        page("model", () => import("@/pages/projects/quality/Model")),
                      ]),
                      page("export", () => import("@/pages/projects/Export")),
                      page("export/import", () => import("@/pages/projects/ImportLabels")),
                      page("settings", () => import("@/pages/projects/Settings"), [
                        page("general", () => import("@/pages/projects/settings/General")),
                        page("models", () => import("@/pages/projects/settings/Conversations")),
                        page("work", () => import("@/pages/projects/settings/Work")),
                        page("people", () => import("@/pages/projects/settings/People")),
                        page("schema", () => import("@/pages/projects/settings/Schema")),
                      ]),
                    ],
                  },
                  page("/datasets", () => import("@/pages/datasets/Datasets")),
                  page("/datasets/:datasetId", () => import("@/pages/datasets/Dataset"), [
                    page("", () => import("@/pages/datasets/Explore")),
                    page("duplicates", () => import("@/pages/datasets/Duplicates")),
                    page("settings", () => import("@/pages/datasets/DatasetSettings")),
                  ]),
                  page("/schemas", () => import("@/pages/schemas/Schemas")),
                  page("/schemas/new", () => import("@/pages/schemas/NewSchema")),
                  page("/schemas/:ontologyId", () => import("@/pages/schemas/Schema")),
                  page("/reports", () => import("@/pages/reports/Reports")),
                  page("/members", () => import("@/pages/members/Members")),
                  page("/account", () => import("@/pages/account/Account")),
                  page("/new-organization", () => import("@/pages/settings/NewOrganization")),
                  page("/settings", () => import("@/pages/settings/Settings"), [
                    page("general", () => import("@/pages/settings/General")),
                    page("roles", () => import("@/pages/settings/Roles")),
                    page("sign-in", () => import("@/pages/settings/SignInSettings")),
                    page(
                      "sign-in/:connectionId",
                      () => import("@/pages/settings/sign-in/Provider"),
                    ),
                    page("api-keys", () => import("@/pages/settings/ApiKeys")),
                    page("storage", () => import("@/pages/settings/Storage")),
                    page("storage/:connectionId", () => import("@/pages/settings/storage/Bucket")),
                    page("models", () => import("@/pages/settings/Models")),
                    page("webhooks", () => import("@/pages/settings/Webhooks")),
                    page("webhooks/:webhookId", () => import("@/pages/settings/webhooks/Webhook")),
                    page("audit", () => import("@/pages/settings/Audit")),
                  ]),
                  { path: "*", element: <NotFound /> },
                ],
              },
            ],
          },
          // The editors use the whole window.
          {
            path: "/projects/:projectId/label",
            lazy: async () => ({ Component: (await import("@/editor/EditorPage")).QueuePage }),
          },
          page("/projects/:projectId/grid", () => import("@/editor/grid/GridPage")),
          {
            path: "/tasks/:taskId",
            lazy: async () => ({ Component: (await import("@/editor/EditorPage")).EditorPage }),
          },
        ],
      },
      // All components on one page, to look at while working on them.
      ...(import.meta.env.DEV
        ? [
            page("/kit", () => import("@/pages/kit/Kit")),
            page("/kit/map", () => import("@/pages/kit/MapKit")),
          ]
        : []),
    ],
  },
];
