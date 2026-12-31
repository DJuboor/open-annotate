import "./styles.css";
import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router";
import { queries } from "@/api/client";
import { sendLeftBehind } from "@/editor/later";
import { keepUpWithTranslation } from "@/lib/translated";
import { ConfirmHost, keepMissedFilesOut, ToastHost, TooltipProvider } from "@/ui";
import { router } from "./router";

keepUpWithTranslation();
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queries}>
      <TooltipProvider delayDuration={350} skipDelayDuration={150}>
        <RouterProvider router={router} />
        <ConfirmHost />
        <ToastHost />
      </TooltipProvider>
    </QueryClientProvider>
  </StrictMode>,
);

keepMissedFilesOut();
void sendLeftBehind();
window.addEventListener("online", () => void sendLeftBehind());
