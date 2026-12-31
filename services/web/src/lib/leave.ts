import { useEffect } from "react";
import { useBlocker } from "react-router";
import { confirm } from "@/ui";

/** Asks before somebody leaves a page and loses something. `loses` says what, or null. Once per page. */
export function useLeaving(loses: string | null): void {
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      loses !== null && currentLocation.pathname !== nextLocation.pathname,
  );
  useEffect(() => {
    if (blocker.state !== "blocked") return;
    void confirm({ title: "Leave this page?", body: loses, action: "Leave" }).then((yes) =>
      yes ? blocker.proceed() : blocker.reset(),
    );
  }, [blocker, loses]);
  useEffect(() => {
    if (loses === null) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [loses]);
}
