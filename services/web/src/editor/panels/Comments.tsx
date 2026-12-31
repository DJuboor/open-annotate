/** Talking about a task, in general or about one label. */
import { Check, RotateCcw, Trash2 } from "lucide-react";
import { useState } from "react";
import { http, type Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { useMedia } from "@/lib/media";
import { bringIntoSight } from "@/lib/scroll";
import { useMe } from "@/shell/me";
import { Ago, Avatar, Button, confirm, IconButton, Textarea, toastError } from "@/ui";
import { useClasses, useEditor, useSession } from "../context";
import { AsideHeader } from "./History";

type Comment = Schemas["CommentOut"];

const show = (element: Element | null) => {
  if (element) bringIntoSight(element);
};

export function Comments({ onClose }: { onClose: () => void }) {
  const me = useMe();
  const session = useSession();
  const classes = useClasses();
  const { comments, task } = useEditor((s) => s.workspace);
  const labels = useEditor((s) => s.labels);
  const selected = useEditor((s) => s.selected);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  const touch = useMedia("(pointer: coarse)");
  const about = selected.size === 1 ? labels.get([...selected][0]!) : undefined;
  const nameOf = (id: unknown) => {
    const label = labels.get(String(id));
    return label && (classes.get(label.class_id)?.name ?? label.class_id);
  };

  const attempt = async (act: () => Promise<void>) => {
    setBusy(true);
    await act().catch(toastError);
    setBusy(false);
  };
  const add = () =>
    attempt(async () => {
      if (!text.trim()) return;
      const { data } = await http.POST("/tasks/{task_id}/comments", {
        params: { path: { task_id: task.id } },
        body: { body: text.trim(), anchor: about ? { annotation_id: about.id } : null },
      });
      session.setComments([...comments, data!]);
      setSent(data!.id);
      setText("");
    });
  const change = (comment: Comment, body: Schemas["CommentPatch"]) =>
    attempt(async () => {
      const { data } = await http.PATCH("/comments/{comment_id}", {
        params: { path: { comment_id: comment.id } },
        body,
      });
      session.setComments(comments.map((c) => (c.id === comment.id ? data! : c)));
    });
  const remove = (comment: Comment) =>
    attempt(async () => {
      if (!(await confirm({ title: "Delete this comment?", action: "Delete", danger: true })))
        return;
      await http.DELETE("/comments/{comment_id}", { params: { path: { comment_id: comment.id } } });
      session.setComments(comments.filter((c) => c.id !== comment.id));
    });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <AsideHeader title="Comments" onClose={onClose} />
      <ul className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 pt-1 pb-4">
        {comments.length === 0 && (
          <li className="text-pretty text-ink-2">
            Nobody has written anything yet. Ask a question or point something out. To write about
            one label, select it first.
          </li>
        )}
        {comments.map((c) => {
          const label = c.anchor?.annotation_id;
          return (
            <li
              key={c.id}
              ref={c.id === sent ? show : undefined}
              className={cn("group flex gap-2.5", c.resolved_at && "opacity-60")}
            >
              <Avatar name={c.author?.name ?? "?"} />
              <div className="min-w-0 flex-1">
                <p className="flex min-h-7 items-center gap-2 text-caption text-ink-3">
                  <span className="truncate font-medium text-ink text-small">
                    {c.author?.name ?? "Somebody"}
                  </span>
                  <Ago value={c.created_at} />
                  <span className="ml-auto flex pointer-fine:opacity-0 focus-within:opacity-100 group-hover:opacity-100">
                    <IconButton
                      icon={c.resolved_at ? RotateCcw : Check}
                      label={c.resolved_at ? "Open again" : "Resolve"}
                      size="xs"
                      disabled={busy}
                      onClick={() => change(c, { resolved: !c.resolved_at })}
                    />
                    {c.author?.id === me.id && (
                      <IconButton
                        icon={Trash2}
                        label="Delete"
                        size="xs"
                        disabled={busy}
                        onClick={() => remove(c)}
                      />
                    )}
                  </span>
                </p>
                {label != null && nameOf(label) && (
                  <button
                    type="button"
                    onClick={() => session.select([String(label)])}
                    className="mb-1 rounded-xs text-accent-ink text-caption hover:underline pointer-coarse:py-2"
                  >
                    On {nameOf(label)}
                  </button>
                )}
                <p
                  dir="auto"
                  className="whitespace-pre-wrap leading-normal [overflow-wrap:anywhere]"
                >
                  {c.body}
                </p>
              </div>
            </li>
          );
        })}
      </ul>
      <form
        className="shrink-0 border-t p-3"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <Textarea
          autoFocus={!touch}
          rows={2}
          aria-label="New comment"
          placeholder={about ? `Comment on this ${nameOf(about.id)}` : "Comment on this task"}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              e.stopPropagation();
              void add();
            }
          }}
          className="text-small"
        />
        <div className="mt-2 flex justify-end">
          <Button type="submit" size="xs" disabled={!text.trim()} loading={busy}>
            Comment
          </Button>
        </div>
      </form>
    </div>
  );
}
