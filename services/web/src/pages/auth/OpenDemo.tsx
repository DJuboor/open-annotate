import { useEffect } from "react";
import { useLocation } from "react-router";
import { api } from "@/api/client";
import { AuthPage, FormError, Go } from "./Frame";

/** In place of signing in to the public demo: a click gives everybody a copy for themselves. */
export function OpenDemo({ onDone }: { onDone: () => void }) {
  const { hash, state } = useLocation();
  const { mutate, isPending, error } = api.useMutation("post", "/auth/visit", {
    onSuccess: onDone,
  });
  // The public site leads to #start, so the click there is enough. Search engines do not follow it.
  const startsNow = hash === "#start";
  useEffect(() => {
    if (!startsNow) return;
    const soon = setTimeout(() => mutate({}));
    return () => clearTimeout(soon);
  }, [startsNow, mutate]);
  return (
    <AuthPage
      title={state?.hasEnded ? "Your copy of the demo has ended" : "Try OpenAnnotate"}
      description={
        state?.hasEnded
          ? "A copy is there for three hours, and ends sooner when nobody uses it. You can open a new one."
          : "You get your own copy of an invented team's work: photos, video, CT scans, 3D scans, audio, text and chats. Label it, review it and change what you like."
      }
    >
      {error && (
        <div className="mb-6">
          <FormError error={error} />
        </div>
      )}
      <Go loading={isPending} onClick={() => mutate({})}>
        {isPending ? "Making your copy" : "Open the demo"}
      </Go>
      <p className="mt-4 text-body text-ink-3">
        {isPending
          ? "This takes ten seconds longer when nobody was here for a while."
          : "No account needed. Nobody else sees your copy, and it is deleted after three hours."}
      </p>
    </AuthPage>
  );
}
