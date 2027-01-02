/**
 * The whole app on the public site, to try it. No server is behind it: server.ts answers from what
 * record-demo.mjs recorded, so it costs nothing and nobody can break it for others.
 */
import { createHashRouter, type RouteObject } from "react-router";
import { openInstructionsOnlyOnDemand } from "@/editor/panels/Instructions";
import { routes } from "@/router";
import { start } from "@/start";
import { toast } from "@/ui";
import "./audit";
import "./duplicates";
import "./exports";
import "./finding";
import "./follows";
import "./items";
import "./lists";
import "./many";
import "./map";
import "./objects";
import "./refine";
import "./rest";
import { answer, NEEDS_SERVER } from "./server";
import "./talks";
import "./tasks";
import { ToTry } from "./ToTry";

// In place of the network, so that a refusal is an error for the app as it is with a server.
const network = window.fetch;
window.fetch = (asked, more) =>
  asked instanceof Request && asked.url.includes("/api/v1/") ? answer(asked) : network(asked, more);
// Files that a server makes when somebody asks for them, such as a table for Excel.
document.addEventListener(
  "click",
  (event) => {
    if (!(event.target as Element).closest("a[href*='/api/']")) return;
    event.preventDefault();
    event.stopPropagation();
    toast(NEEDS_SERVER);
  },
  { capture: true },
);
// The same for those that open without a link, in browsers that can stop it.
const { navigation } = window as { navigation?: EventTarget };
navigation?.addEventListener("navigate", (event) => {
  const { url } = (event as Event & { destination: { url: string } }).destination;
  if (!event.cancelable || !new URL(url).pathname.startsWith("/api/")) return;
  event.preventDefault();
  toast(NEEDS_SERVER);
});
/** The same pages, with something to begin with above the first one. */
const withToTry = (all: RouteObject[]): RouteObject[] =>
  all.map((route) => {
    if (route.children) return { ...route, children: withToTry(route.children) };
    if (route.path !== "/") return route;
    const lazy = async () => {
      const { default: Home } = await import("@/pages/home/Home");
      return {
        element: (
          <>
            <ToTry />
            <Home />
          </>
        ),
      };
    };
    return { path: "/", lazy };
  });
openInstructionsOnlyOnDemand();
// Addresses after a # work on every host, as there is only one page.
start(createHashRouter(withToTry(routes)));
