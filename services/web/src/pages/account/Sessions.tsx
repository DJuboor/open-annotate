import { useState } from "react";
import { api, http, refresh } from "@/api/client";
import { count } from "@/lib/format";
import {
  Ago,
  Badge,
  Button,
  LoadError,
  Panel,
  Section,
  Setting,
  Skeleton,
  toastError,
  Waiting,
} from "@/ui";
import { deviceName } from "./device";

const FEW = 5;

/** Where somebody is signed in, with a way to end each. */
export function Sessions() {
  const { data, error, refetch } = api.useQuery("get", "/me/sessions");
  const [ending, setEnding] = useState<string[]>([]);
  const [showsAll, setShowsAll] = useState(false);
  // This browser first, then those used last.
  const sorted = data?.toSorted(
    (a, b) => Number(b.current) - Number(a.current) || b.last_seen_at.localeCompare(a.last_seen_at),
  );
  const shown = showsAll ? sorted : sorted?.slice(0, FEW);
  const others = data?.filter((s) => !s.current) ?? [];
  const end = async (ids: string[]) => {
    setEnding(ids);
    await Promise.all(
      ids.map((session_id) =>
        http.DELETE("/me/sessions/{session_id}", { params: { path: { session_id } } }),
      ),
    ).catch(toastError);
    await refresh("/me/sessions");
    setEnding([]);
  };
  return (
    <Section
      title="Where you are signed in"
      actions={
        others.length > 1 && (
          <Button
            size="sm"
            loading={ending.length > 1}
            onClick={() => void end(others.map((s) => s.id))}
          >
            Sign out all others
          </Button>
        )
      }
    >
      {error && !data ? (
        <LoadError error={error} retry={refetch} />
      ) : (
        <Panel>
          {shown ? (
            shown.map((s) => (
              <Setting
                key={s.id}
                title={
                  <span className="inline-flex items-center gap-2">
                    {deviceName(s.user_agent)} {s.current && <Badge>This browser</Badge>}
                  </span>
                }
                description={
                  <>
                    {s.ip && `${s.ip} · `}
                    {s.current ? (
                      <>
                        Signed in <Ago value={s.created_at} />
                      </>
                    ) : (
                      <>
                        Last used <Ago value={s.last_seen_at} />
                      </>
                    )}
                  </>
                }
              >
                {!s.current && (
                  <Button
                    size="sm"
                    loading={ending.includes(s.id)}
                    onClick={() => void end([s.id])}
                  >
                    Sign out
                  </Button>
                )}
              </Setting>
            ))
          ) : (
            <Waiting>
              <div className="space-y-2 px-4 py-4 sm:px-5">
                <Skeleton className="w-40" />
                <Skeleton className="w-60" />
              </div>
            </Waiting>
          )}
        </Panel>
      )}
      {shown && data && shown.length < data.length && (
        <Button variant="ghost" className="mt-3" onClick={() => setShowsAll(true)}>
          Show all {count(data.length)}
        </Button>
      )}
    </Section>
  );
}
