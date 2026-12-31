/** Waits for a picture that the server still reads, which takes a minute when it is very large. */
import { useEffect } from "react";
import { http } from "@/api/client";
import { Spinner } from "@/ui";
import { useSession } from "../context";
import { useEditorActions } from "../Frame";

const AGAIN = 2000; // ms

export function Preparing() {
  const session = useSession();
  const { reload } = useEditorActions();
  useEffect(() => {
    const timer = setInterval(async () => {
      const { data } = await http
        .GET("/tasks/{task_id}", {
          params: {
            path: { task_id: session.state.workspace.task.id },
            query: { stage: session.stage },
          },
        })
        .catch(() => ({ data: null }));
      if (data && data.item.state !== "processing") reload();
    }, AGAIN);
    return () => clearInterval(timer);
  }, [session, reload]);
  return (
    <div role="status" className="absolute inset-x-4 top-1/3 text-center text-ink-2">
      <Spinner className="mx-auto mb-3" />
      <p className="text-pretty">
        This picture is being prepared. It opens by itself, after a minute or two when it is very
        large.
      </p>
    </div>
  );
}
