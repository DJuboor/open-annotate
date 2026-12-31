/** An answer to a question stands on the first page of whoever asked until they open its task. */
import { useEffect, useState } from "react";
import { api, http, refresh, type Schemas } from "@/api/client";
import { useMe, useOrg } from "@/shell/me";
import { useEditor, useSession } from "./context";

type Comment = Schemas["CommentOut"];

const EVERY = 20_000; // ms between two looks for an answer, while somebody waits for one

/**
 * Brings in an answer that comes while the task of the question is open.
 *
 * @param isReading Whether the comments are open, so that it is seen there.
 * @returns The answer until somebody saw it, and how to say that they did.
 */
export function useNewAnswer(isReading: boolean): [Comment | undefined, () => void] {
  const session = useSession();
  const me = useMe();
  const org = useOrg();
  const { task, comments } = useEditor((s) => s.workspace);
  const [unread, setUnread] = useState<Comment>();
  const isWaiting = comments.at(-1)?.author?.id === me.id;
  const { data } = api.useQuery(
    "get",
    "/me/answers",
    { params: { query: { org_id: org.id } } },
    { enabled: isWaiting, refetchInterval: EVERY },
  );
  const isAnswered = isWaiting && !!data?.some((a) => a.task_id === task.id);
  useEffect(() => {
    if (!isAnswered) return;
    const params = { path: { task_id: task.id }, query: { stage: session.stage } };
    http.GET("/tasks/{task_id}", { params }).then(
      ({ data: now }) => {
        session.setComments(now!.comments);
        setUnread(now!.comments.at(-1));
      },
      () => {}, // it stays on the first page
    );
  }, [isAnswered, session, task.id]);
  useEffect(() => {
    if (isReading && unread) setUnread(undefined);
  }, [isReading, unread]);
  return [isReading ? undefined : unread, () => setUnread(undefined)];
}

/** Tells the server when somebody opened a task in which others wrote after them. */
export function useSeen(taskId: string, comments: Comment[] = []): void {
  const me = useMe();
  const asked = comments.findLastIndex((c) => c.author?.id === me.id);
  const answer = asked < 0 ? undefined : comments[comments.length - 1];
  const answerId = answer?.author?.id === me.id ? undefined : answer?.id;
  useEffect(() => {
    if (!answerId) return;
    const path = { task_id: taskId };
    http.POST("/tasks/{task_id}/comments/seen", { params: { path } }).then(
      () => refresh("/me/answers"),
      () => {}, // it stays on the first page, and is told again the next time
    );
  }, [taskId, answerId]);
}
