import { TriangleAlert, Unlink, WifiOff } from "lucide-react";
import { useEffect, useState } from "react";
import { useRouteError } from "react-router";
import { Button, ButtonLink, Empty, messageOf } from "@/ui";

const RELOADED = "oa-reloaded";

/**
 * When a page breaks. A page whose code cannot be fetched is cured by loading the app again after
 * an update of the server. Without a connection that would end on an error of the browser, so it
 * waits until the server answers.
 */
export function PageError() {
  const error = useRouteError();
  const isMissing =
    error instanceof Error && /dynamically imported module|Importing a module/.test(error.message);
  const [isOffline, setOffline] = useState(false);
  useEffect(() => {
    if (!isMissing) return;
    let timer = 0;
    const load = async () => {
      const answer = await fetch("/healthz", { cache: "no-store" }).catch(() => null);
      setOffline(!answer?.ok);
      if (!answer?.ok) timer = window.setTimeout(load, 3000);
      // Once is enough. A tab that stays open for weeks can still meet several updates.
      else if (Date.now() - Number(sessionStorage.getItem(RELOADED)) > 60_000) {
        sessionStorage.setItem(RELOADED, String(Date.now()));
        window.location.reload();
      }
    };
    void load();
    return () => window.clearTimeout(timer);
  }, [isMissing]);
  if (isOffline)
    return (
      <Empty icon={WifiOff} title="No connection to the server" className="pt-40">
        This page opens as soon as there is one. Work that was not sent yet is kept in this browser.
      </Empty>
    );
  return (
    <Empty
      icon={TriangleAlert}
      title="This page did not load"
      className="pt-40"
      action={<Button onClick={() => window.location.reload()}>Load it again</Button>}
    >
      {isMissing
        ? "The server was updated, or the connection was gone for a moment."
        : messageOf(error)}
    </Empty>
  );
}

export function NotFound() {
  return (
    <Empty
      icon={Unlink}
      title="There is nothing at this address"
      className="pt-40"
      action={<ButtonLink to="/">Go home</ButtonLink>}
    >
      It may have been deleted, or the link has a typing mistake.
    </Empty>
  );
}
