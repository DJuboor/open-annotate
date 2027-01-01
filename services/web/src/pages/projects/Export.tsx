/** Taking labels out of a project: choose a format, see what it will hold, and download it. */
import { useEffect, useState } from "react";
import { Navigate } from "react-router";
import { api } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { useCanInProject, useProject } from "@/shell/project";
import { Button, Code, Empty, LoadError, Page, toast } from "@/ui";
import { Disclosure } from "./Disclosure";
import {
  Contents,
  type Files,
  Formats,
  hasFiles,
  IncludeFiles,
  optionsOf,
  sharesAreWrong,
  USUAL,
  type Wanted,
} from "./export/Form";
import { exportCode, type Format, loadCode, needsFiles, rank } from "./export/formats";
import { History, Made, useMakeExport } from "./export/History";
import { Amount, Preview, useExportPreview } from "./export/Preview";
import { Readers } from "./export/Readers";
import { ExchangeTabs } from "./export/Tabs";

export default function Export() {
  const canExport = useCanInProject("labels.export");
  const canImport = useCanInProject("project.manage");
  const project = useProject();
  const { data, error, refetch } = api.useQuery("get", "/formats", {}, { staleTime: 3_600_000 });
  if (!canExport && canImport) return <Navigate to="import" replace />;
  return (
    <Page title="Export" tabs={<ExchangeTabs />}>
      {!canExport ? (
        <Empty title="You cannot export labels of this project">
          A manager can do it for you, or change your role.
        </Empty>
      ) : error && !data ? (
        <LoadError error={error} retry={refetch} />
      ) : (
        data && <Maker key={project.id} formats={data} />
      )}
    </Page>
  );
}

function Maker({ formats }: { formats: Format[] }) {
  const project = useProject();
  const { one, set } = useAddress();
  const [wanted, setWanted] = useState(USUAL);
  const ranked = rank(formats, project);
  const chosen = ranked.fitting.find((f) => f.format.id === one("format")) ?? ranked.fitting[0]!;
  const { format } = chosen;
  // Whether they come along at first depends on how large they are, which the preview says.
  const [about, setAbout] = useState<Files | null>(null);
  const options = optionsOf(wanted, format, about);
  const isWrong = sharesAreWrong(wanted) || wanted.classes?.length === 0;
  const preview = useExportPreview(project.id, format, options, !isWrong);
  useEffect(() => {
    if (preview.data) setAbout(preview.data);
  }, [preview.data]);
  const make = useMakeExport();
  const files = preview.data?.files.map((f) => f.name) ?? [];
  const isEmpty = preview.data?.items === 0;
  const asked = make.variables?.body;
  // After another choice, the file from before would not be what the page shows.
  const isMade =
    asked?.format === format.id && JSON.stringify(asked.options) === JSON.stringify(options);
  const change = (changes: Partial<Wanted>) => setWanted((now) => ({ ...now, ...changes }));
  const load = loadCode(format.id, files, project.modality);
  return (
    <>
      {/* On phones: what to choose, then what it gives. The button stays at the lower edge. */}
      <div className="flex flex-col gap-x-16 gap-y-10 lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(0,30rem)]">
        <div className="space-y-12">
          <div className="space-y-5">
            <Formats ranked={ranked} value={format.id} onChange={(id) => set({ format: id })} />
            {needsFiles(format) && hasFiles(project) && (
              <IncludeFiles format={format} wanted={wanted} files={about} onChange={change} />
            )}
          </div>
          <Contents format={format} wanted={wanted} files={about} onChange={change} />
        </div>
        <section
          aria-label="What you will get"
          className={cn(
            "flex min-w-0 flex-col gap-6 lg:sticky lg:top-6 lg:self-start",
            // Nobody should fill in a form to find out at its end that there is nothing.
            isEmpty ? "max-lg:order-first" : "max-lg:contents",
          )}
        >
          <Amount found={preview} />
          {!isEmpty && (
            <div className="flex flex-wrap items-center gap-3 stays">
              <Button
                variant="primary"
                size="lg"
                className="max-md:w-full"
                loading={make.isPending}
                disabled={isWrong || !preview.data}
                onClick={() =>
                  make.mutate(
                    {
                      params: { path: { project_id: project.id } },
                      body: { name: format.name, format: format.id, options },
                    },
                    { onSuccess: () => toast("Making the export. You can go on working") },
                  )
                }
              >
                Export {format.name}
              </Button>
              {isMade && make.data && (
                // On a phone it lies over the choices, which would show through.
                <div className="max-md:w-full max-md:rounded-md max-md:bg-surface max-md:[&_a]:w-full">
                  <Made id={make.data.id} />
                </div>
              )}
            </div>
          )}
          <Preview
            format={format}
            found={preview}
            onSuggestions={
              wanted.labels === "suggestions" || project.workflow.talk
                ? undefined
                : () => setWanted((now) => ({ ...now, which: "all", labels: "suggestions" }))
            }
          />
          {format.id === "measurements" && !isEmpty && !isWrong && <Readers options={options} />}
        </section>
      </div>
      <History formats={formats} />
      <Disclosure title="Do this from code" className="mt-10 max-w-3xl">
        <p className="mb-3 text-ink-2 text-small">
          The same export from a program, for example every night before training.
        </p>
        <Code>{exportCode(project, format.id, options)}</Code>
        {load && (
          <>
            <p className="mt-4 mb-1.5 text-ink-2 text-small">Then open it</p>
            <Code>{load}</Code>
          </>
        )}
      </Disclosure>
    </>
  );
}
