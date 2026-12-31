import { useQuery } from "@tanstack/react-query";
import { Check, CircleAlert, CircleDashed } from "lucide-react";
import { useState } from "react";
import { http, refresh, type Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { Button, Code, messageOf, Spinner } from "@/ui";
import { CORS_PLACE, type Store } from "./access";

type Outcome = Schemas["StorageCheck"] & { browser: boolean | null };

/** Has the server list and read the bucket, then loads a file in this browser as editors do. */
async function check(id: string): Promise<Outcome> {
  const { data } = await http.POST("/storage/{storage_connection_id}/check", {
    params: { path: { storage_connection_id: id } },
  });
  if (!data) throw new Error("The server gave no answer");
  if (!data.sample_url) {
    void refresh("/orgs/{org_id}/storage"); // the list keeps what came of it
    return { ...data, browser: null };
  }
  const loads = await fetch(data.sample_url, { headers: { Range: "bytes=0-0" } }).then(
    (r) => r.ok,
    () => false,
  );
  await http.POST("/storage/{storage_connection_id}/check/browser", {
    params: { path: { storage_connection_id: id } },
    body: { loads },
  });
  void refresh("/orgs/{org_id}/storage");
  return { ...data, browser: loads };
}

/** Whether a bucket works. It is checked again after every save. */
export function useBucketCheck(id: string | undefined, saves = 0) {
  const { data, error, isFetching, refetch } = useQuery({
    queryKey: ["bucket check", id, saves],
    queryFn: () => check(id!),
    enabled: !!id,
    staleTime: 60_000,
    retry: false,
  });
  return {
    data,
    error,
    isFetching,
    refetch,
    works: !isFetching && !!data?.can_read && !!data.browser,
  };
}

export type Checked = ReturnType<typeof useBucketCheck>;

/** What was tried, what is wrong and what to do about it. */
export function BucketCheck({
  checked: { data, error, isFetching, refetch },
  bucket,
  store,
  onProxy,
}: {
  checked: Checked;
  bucket: string;
  store: Store;
  onProxy: () => void;
}) {
  const found = isFetching ? undefined : data;
  const wrong = !isFetching && (error ? messageOf(error) : data?.error);
  return (
    <section aria-live="polite">
      <div className="flex flex-wrap items-start gap-x-8 gap-y-5">
        <ul className="min-w-56 flex-1 space-y-2.5 text-body">
          <Tried ok={found?.can_list} busy={isFetching}>
            {(can) => `This server ${can} list the files`}
          </Tried>
          <Tried ok={found?.can_read} busy={isFetching} skipped={found && !found.can_list}>
            {(can) => `This server ${can} read a file`}
          </Tried>
          <Tried ok={found?.browser} busy={isFetching} skipped={found?.browser === null}>
            {(can) => `Your browser ${can} load a file`}
          </Tried>
        </ul>
        {found?.browser && found.sample_url && <Sample url={found.sample_url} />}
      </div>
      {wrong && (
        <p
          role="alert"
          className="mt-5 max-w-[66ch] text-pretty text-reading [overflow-wrap:anywhere]"
        >
          {wrong}.
        </p>
      )}
      {found?.browser === false && (
        <div className="mt-5 max-w-[72ch] text-body">
          {found.cors_rule ? (
            <>
              <p>
                The bucket does not let web pages read from it yet.{" "}
                {CORS_PLACE[store].replaceAll("BUCKET", bucket)}
              </p>
              <Code className="mt-3">{found.cors_rule}</Code>
              <p className="mt-4">
                Then check again. If you cannot change the bucket, or browsers cannot reach it:
              </p>
              <Button className="mt-3" onClick={onProxy}>
                Send files through this server
              </Button>
            </>
          ) : (
            "The file could not be loaded through this server. Check that it is running and look at its log."
          )}
        </div>
      )}
      <Button className="mt-5" onClick={() => refetch()} disabled={isFetching}>
        Check again
      </Button>
    </section>
  );
}

/** The file that the check loaded, when it is a picture. */
function Sample({ url }: { url: string }) {
  const [isPicture, setPicture] = useState(true);
  if (!isPicture) return null;
  return (
    <figure className="w-56 max-sm:w-full">
      <img
        src={url}
        alt=""
        onError={() => setPicture(false)}
        className="max-h-56 w-full rounded-md bg-pressed object-cover"
      />
      <figcaption className="mt-1.5 text-ink-3 text-small">A file from the bucket</figcaption>
    </figure>
  );
}

function Tried({
  ok,
  busy,
  skipped = false,
  children,
}: {
  ok?: boolean | null;
  busy: boolean;
  skipped?: boolean;
  children: (can: string) => string;
}) {
  const pending = busy || skipped || ok == null;
  return (
    <li className={cn("flex items-center gap-2.5", pending && "text-ink-3")}>
      {busy ? (
        <Spinner />
      ) : pending ? (
        <CircleDashed className="size-4" role="img" aria-label="Not tried" />
      ) : ok ? (
        <Check className="size-4 text-good" role="img" aria-label="Works" />
      ) : (
        <CircleAlert className="size-4 text-bad" role="img" aria-label="Does not work" />
      )}
      {children(!pending && !ok ? "cannot" : "can")}
      {pending && !busy && <span className="text-small">not tried yet</span>}
    </li>
  );
}
