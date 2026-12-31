/**
 * The demo: the editors of the product on a server in memory. It runs in a frame of its own, so
 * its keys, dialogs and scrolling never get in the way of the page around it.
 */
import "../../styles.css";
import "./demo.css";
import "@/lib/theme";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { http, queries } from "@/api/client";
import { provideSegmenter } from "@/editor/image/SmartSelect";
import { MemoryServer } from "@/editor/memory";
import { SignedIn } from "@/shell/me";
import { ConfirmHost, ToastHost, TooltipProvider } from "@/ui";
import type { FromDemo } from "../kinds";
import { Demo } from "./Demo";

const server = new MemoryServer();
server.models = Promise.resolve([
  { id: "edgetam", license: "Apache-2.0", files: {}, config: { task: "segment" } },
]);
http.use({ onRequest: ({ request }) => server.answer(request) });

// Turning the wheel scrolls the page until somebody works in the editor. Pinching always zooms.
let working = false;
window.addEventListener("pointerdown", () => {
  working = true;
});
document.documentElement.addEventListener("pointerleave", () => {
  working = false;
});
window.addEventListener(
  "wheel",
  (event) => {
    if (!working && !event.ctrlKey) event.stopPropagation();
  },
  { capture: true, passive: true },
);

// The braces matter. Safari forgets a function that returns what it calls, and then takes the page
// around this one for the sender.
const tell = (message: FromDemo): void => {
  window.parent.postMessage(message, window.location.origin);
};

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={queries}>
    <TooltipProvider delayDuration={350} skipDelayDuration={150}>
      <MemoryRouter>
        <SignedIn>
          <Demo server={server} tell={tell} provide={provideSegmenter} />
        </SignedIn>
      </MemoryRouter>
      <ConfirmHost />
      <ToastHost />
    </TooltipProvider>
  </QueryClientProvider>,
);
