/** Which version of the label schema people label with, and moving to another one. */
import { Shapes } from "lucide-react";
import { useState } from "react";
import { api, type Schemas } from "@/api/client";
import { date, plural } from "@/lib/format";
import { markable } from "@/lib/labels";
import { useProject } from "@/shell/project";
import { Badge, Button, ButtonLink, LoadError, Section, Skeleton, Waiting } from "@/ui";
import { SchemaPicture } from "../../schemas/SchemaPicture";
import { FinishedBefore, Misfits } from "../tasks/Misfits";
import { Move } from "./Move";

type Version = Schemas["VersionOut"];

export default function Schema() {
  const project = useProject();
  const { ontology } = project;
  const { data, error, refetch } = api.useQuery("get", "/ontologies/{ontology_id}/versions", {
    params: { path: { ontology_id: ontology.ontology_id } },
  });
  const [moving, setMoving] = useState<Version | null>(null);
  const versions = data && [...data].sort((a, b) => b.version - a.version);
  const { questions = [], relations = [] } = project.label_schema;
  const classes = markable(project.label_schema);
  const has = [
    classes.length > 0 && plural(classes.length, "class", "classes"),
    relations.length > 0 && plural(relations.length, "relation"),
    questions.length > 0 && plural(questions.length, "question"),
  ].filter(Boolean);
  const newer = versions?.find((v) => v.version > ontology.version);
  return (
    <>
      <div className="grid items-center gap-x-8 gap-y-5 md:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
        <SchemaPicture
          schema={project.label_schema}
          modality={project.modality}
          photo={project.covers[0]?.thumb_url}
          className="w-full"
        />
        <div className="min-w-0">
          <h2 className="font-[620] text-heading">{ontology.name}</h2>
          <p className="num mt-1 text-body text-ink-2">
            People label with version {ontology.version}: {has.join(", ") || "nothing in it yet"}.
          </p>
          <Misfits projectId={project.id} />
          <FinishedBefore project={project} />
          <div className="mt-4 flex flex-wrap gap-2">
            {newer && (
              <Button variant="primary" onClick={() => setMoving(newer)}>
                Use version {newer.version}…
              </Button>
            )}
            <ButtonLink icon={Shapes} to={`/schemas/${ontology.ontology_id}`}>
              Open the schema
            </ButtonLink>
          </div>
          <p className="mt-4 max-w-[52ch] text-pretty text-ink-3 text-small">
            {newer
              ? `Version ${newer.version} is newer. You see what it changes before people label with it.`
              : "What you change in the schema reaches this project only when you publish it as a new version and choose that version here."}
          </p>
        </div>
      </div>
      <Section title="Versions">
        {error && !data ? (
          <LoadError error={error} retry={refetch} />
        ) : !versions ? (
          <Waiting>
            <Skeleton className="h-28 w-full" />
          </Waiting>
        ) : (
          <ul className="divide-y">
            {versions.map((v) => (
              <li key={v.id} className="flex min-h-15 items-center gap-x-4 py-2.5">
                <div className="min-w-0 flex-1">
                  <p className="num font-[580] text-body">Version {v.version}</p>
                  <p className="text-ink-3 text-small [overflow-wrap:anywhere]">
                    {[
                      v.note,
                      `${date(v.created_at)}${v.created_by ? ` by ${v.created_by.name}` : ""}`,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
                {v.version === ontology.version ? (
                  <Badge tone="good">In use here</Badge>
                ) : (
                  v !== newer && (
                    <Button size="sm" onClick={() => setMoving(v)}>
                      Use version {v.version}…
                    </Button>
                  )
                )}
              </li>
            ))}
          </ul>
        )}
      </Section>
      {moving && <Move project={project} to={moving} onClose={() => setMoving(null)} />}
    </>
  );
}
