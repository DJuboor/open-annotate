/**
 * The whole app on the public site, to try it. No server is behind it: server.ts answers from what
 * record-demo.mjs recorded, so it costs nothing and nobody can break it for others.
 */
import { createHashRouter } from "react-router";
import { http } from "@/api/client";
import { routes } from "@/router";
import { start } from "@/start";
import { toast } from "@/ui";
import "./follows";
import "./lists";
import "./many";
import "./map";
import "./rest";
import { answer, NEEDS_SERVER } from "./server";
import "./tasks";

http.use({ onRequest: ({ request }) => answer(request) });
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
// Addresses after a # work on every host, as there is only one page.
start(createHashRouter(routes));
