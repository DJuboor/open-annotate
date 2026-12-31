/** The app around a router: main.tsx starts it, and so does the demo on the public site. */
import "./styles.css";
import { QueryClientProvider } from "@tanstack/react-query";
import { type ComponentProps, type ReactNode, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router";
import { queries } from "@/api/client";
import { keepUpWithTranslation } from "@/lib/translated";
import { ConfirmHost, keepMissedFilesOut, ToastHost, TooltipProvider } from "@/ui";

export function start(router: ComponentProps<typeof RouterProvider>["router"], more?: ReactNode) {
  keepUpWithTranslation();
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <QueryClientProvider client={queries}>
        <TooltipProvider delayDuration={350} skipDelayDuration={150}>
          <RouterProvider router={router} />
          {more}
          <ConfirmHost />
          <ToastHost />
        </TooltipProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
  keepMissedFilesOut();
}
