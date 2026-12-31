/** The draft before it is published: what changes, what that means for work under way, and the button. */
import { useEffect, useState } from "react";
import { api, http, refresh } from "@/api/client";
import { plural } from "@/lib/format";
import { useProjectQuery } from "@/shell/project";
import { Button, Field, messageOf, Notice, Spinner, Textarea, toast, toastError } from "@/ui";
import { moveTo } from "../projects/settings/Move";
import { things } from "../projects/workflow";
import { Problems } from "./About";
import { ChangeList } from "./Changes";
import { sizeOf } from "./contents";
import { useDraft, useDraftState } from "./draft";
import { useProjectsWith } from "./Projects";

export function Unpublished({ onDesign }: { onDesign: () => void }) {
  const draft = useDraft();
  const detail = useDraftState((s) => s.detail);
  const problems = useDraftState((s) => s.problems);
  const saving = useDraftState((s) => s.saving);
  const clash = useDraftState((s) => s.clash);
  const schema = useDraftState((s) => s.schema);
  const [note, setNote] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => void draft.flush(), [draft]);
  const ready = saving === "saved" && !clash;
  const first = detail.latest_version === 0;
  const next = detail.latest_version + 1;
  const { projects, hidden } = useProjectsWith(detail);
  const { data: changes, error: wrong } = api.useQuery(
    "get",
    "/ontologies/{ontology_id}/changes",
    { params: { path: { ontology_id: detail.id } } },
    { enabled: ready && !problems.length && !first, gcTime: 0, staleTime: 0 },
  );
  const lost = (changes ?? []).some((c) => c.breaking && c.label_count);

  // One project whose labels all fit goes along. Otherwise there is something to decide first.
  const only = detail.project_count === 1 ? projects[0] : undefined;
  const { data: mine } = useProjectQuery(only?.id);
  const goesAlong =
    !!only &&
    !only.archived_at &&
    only.ontology.version === detail.latest_version &&
    !!mine?.permissions.includes("project.manage") &&
    !!changes &&
    !lost;

  const publish = async () => {
    setBusy(true);
    try {
      await draft.flush();
      const { data } = await http.POST("/ontologies/{ontology_id}/publish", {
        params: { path: { ontology_id: detail.id } },
        body: {
          note: note.trim() || null,
          base_revision: draft.store.getState().detail.revision,
        },
      });
      void refresh("/orgs/{org_id}/ontologies");
      await refresh("/ontologies/{ontology_id}/versions");
      if (goesAlong) await moveTo(only, data!).catch(toastError);
      else toast(`Version ${data!.version} is published`);
      await draft.reload();
    } catch (e) {
      setError(e);
      await draft.reload();
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-label="Not published yet"
      className="rounded-md bg-surface p-5 shadow-card sm:p-6"
    >
      <h2 className="num font-[620] text-heading">Version {next} is not published yet</h2>
      {problems.length > 0 ? (
        <>
          <p className="mt-1 mb-3 text-body text-ink-2">
            {problems.length === 1 ? "One thing has" : `${problems.length} things have`} to be
            corrected first. Choose one to go there.
          </p>
          <Problems onGo={onDesign} />
        </>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void publish();
          }}
          className="mt-4 grid gap-x-10 gap-y-6 lg:grid-cols-[minmax(0,1fr)_20rem]"
        >
          <div className="min-w-0">
            {first ? (
              <p className="text-body text-ink-2">
                {sizeOf(schema)}. Projects can label with it from then on, and you can go on
                changing the draft.
              </p>
            ) : changes ? (
              changes.length ? (
                <ChangeList changes={changes} />
              ) : (
                <p className="text-body text-ink-2">
                  People would not notice a difference to version {detail.latest_version}.
                </p>
              )
            ) : (
              !wrong && <Spinner className="text-ink-3" />
            )}
          </div>
          <div className="space-y-5">
            {!first && (
              <div className="text-ink-2 text-small">
                <h3 className="mb-1 font-[620] text-ink">For work under way</h3>
                <p className="text-pretty">
                  {detail.project_count === 0
                    ? "No project labels with it yet, so nothing changes for anybody."
                    : goesAlong
                      ? `People label with version ${next} in “${only.name}” right away. Finished ${things(2, only.modality)} keep their labels.`
                      : `Nothing changes for ${[
                          ...projects.map((p) => `“${p.name}”`),
                          ...(hidden > 0 ? [`${plural(hidden, "project")} you cannot see`] : []),
                        ].join(
                          ", ",
                        )} until you move ${detail.project_count === 1 ? "it" : "them"} to the new version. You can do that right here after you publish.`}
                </p>
                {lost && (
                  <p className="mt-2 text-pretty">
                    Labels are never deleted. Those that no longer fit stay as they are, and people
                    see what to correct when they open them.
                  </p>
                )}
              </div>
            )}
            <Field label="Note" optional>
              <Textarea
                rows={2}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder={first ? "What it is for" : "Why it changed"}
              />
            </Field>
            {(!!error || !!wrong || clash) && (
              <Notice tone="bad">
                {clash
                  ? `${clash.who} changed the same things. Decide that first.`
                  : messageOf(error ?? wrong)}
              </Notice>
            )}
            <Button
              type="submit"
              variant="primary"
              size="lg"
              className="w-full"
              loading={busy}
              disabled={!ready}
            >
              <span className="truncate">
                {goesAlong ? `Publish and use it in ${only.name}` : `Publish version ${next}`}
              </span>
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
