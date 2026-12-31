/** What the settings show while nothing is chosen: the label schema as a whole. */
import { ArrowRight } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { http, refresh } from "@/api/client";
import { Cover, Textarea, toastError } from "@/ui";
import { FormPart, useDesigner } from "./designer";
import { useDraft, useDraftState } from "./draft";
import { type Part, type Thing, titleOf } from "./edits";
import { useProjectsWith } from "./Projects";

const NOUN: Record<Part, string> = {
  classes: "Class",
  questions: "Question",
  relations: "Relation",
};

/** What has to be corrected before it can be published. Choosing one goes to its place. */
export function Problems({ onGo }: { onGo?: () => void }) {
  const { show } = useDesigner();
  const schema = useDraftState((s) => s.schema);
  const problems = useDraftState((s) => s.problems);
  return (
    <ul className="-mx-2">
      {problems.map(({ path, message }) => {
        const [part, index] = path.split(".") as [Part, string];
        const thing = (schema[part] as Thing[] | undefined)?.[Number(index)];
        return (
          <li key={`${path} ${message}`}>
            <button
              type="button"
              onClick={() => {
                if (thing) show(part, thing.id);
                onGo?.();
              }}
              className="flex w-full items-start gap-2 rounded-sm px-2 py-2 text-left text-small hover:bg-hover pointer-coarse:py-3"
            >
              <span className="min-w-0 flex-1">
                {thing && (
                  <span className="block font-[580]">
                    {titleOf(thing) || `${NOUN[part]} ${Number(index) + 1}`}
                  </span>
                )}
                <span className="text-bad">{message}</span>
              </span>
              <ArrowRight className="mt-0.5 size-4 shrink-0 text-ink-3" aria-hidden />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export function About() {
  const draft = useDraft();
  const detail = useDraftState((s) => s.detail);
  const schema = useDraftState((s) => s.schema);
  const problems = useDraftState((s) => s.problems.length);
  const { projects, hidden } = useProjectsWith(detail);
  const empty = !schema.classes.length && !schema.questions.length;
  const [text, setText] = useState(detail.description ?? "");
  const save = async () => {
    const description = text.trim() || null;
    if (description === (detail.description ?? null)) return;
    try {
      await http.PATCH("/ontologies/{ontology_id}", {
        params: { path: { ontology_id: detail.id } },
        body: { description },
      });
      draft.described({ description });
      void refresh("/orgs/{org_id}/ontologies");
    } catch (error) {
      toastError(error);
    }
  };
  return (
    <>
      <FormPart title={empty ? "What should people label?" : "This label schema"}>
        <p className="text-pretty text-ink-2 text-small">
          {empty
            ? "Classes are what they mark, questions are what they answer. Write the first ones into the structure, or paste a list there."
            : draft.readOnly
              ? "Choose something in the structure or in the preview to see everything about it."
              : "Choose something in the structure or in the preview to change it. Projects keep what they have until you publish."}
        </p>
      </FormPart>
      {problems > 0 && (
        <FormPart title="To correct" note={problems}>
          <Problems />
        </FormPart>
      )}
      <FormPart title="Description">
        <Textarea
          rows={3}
          aria-label="Description of the label schema"
          placeholder="What it is for"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onBlur={save}
          className="px-2.5 py-1.5 text-small"
        />
      </FormPart>
      <FormPart title="Used by">
        {detail.project_count === 0 && (
          <p className="text-ink-3 text-small">No project labels with it yet.</p>
        )}
        <ul className="-mx-2">
          {projects.map((p) => (
            <li key={p.id}>
              <Link
                to={`/projects/${p.id}`}
                className="flex min-h-11 items-center gap-3 rounded-sm px-2 text-small hover:bg-hover"
              >
                <Cover
                  looks={p.covers}
                  modality={p.modality}
                  room={1}
                  className="size-8 rounded-[8px]"
                />
                <span className="min-w-0 flex-1 truncate font-[560]">{p.name}</span>
                <span className="num text-ink-3">
                  Version {p.ontology.version}
                  {p.archived_at && ", archived"}
                </span>
              </Link>
            </li>
          ))}
        </ul>
        {hidden > 0 && (
          <p className="mt-1 text-ink-3 text-small">
            {projects.length > 0 && "And "}
            {hidden} {hidden === 1 ? "project" : "projects"} you cannot see
          </p>
        )}
      </FormPart>
    </>
  );
}
