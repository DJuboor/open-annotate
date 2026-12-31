import { ArrowRight } from "lucide-react";
import { Link } from "react-router";
import { api } from "@/api/client";
import { count, plural } from "@/lib/format";
import { PHONE, useMedia } from "@/lib/media";
import { FileButtons } from "@/pages/datasets/add/pick";
import { useBeginning } from "@/pages/datasets/add/useIntake";
import { mainKind, useUsable } from "@/pages/projects/DataPicker";
import { items } from "@/pages/projects/workflow";
import { useOrg } from "@/shell/me";
import { ButtonLink, FileDrop, Notice, Section, Spinner } from "@/ui";
import { BigCard, CARDS } from "./Rows";
import { ABOUT_SAMPLES, AddSamples, SampleTiles, useSamples } from "./Samples";

/** An organization without projects: go on with data that is here, drop files, or try the samples. */
export function Start() {
  const org_id = useOrg().id;
  const { take, isTaking, problem } = useBeginning();
  const samples = useSamples();
  const { data: archived } = api.useQuery("get", "/orgs/{org_id}/projects", {
    params: { path: { org_id }, query: { archived: true } },
  });
  const { datasets } = useUsable();
  // With projects in the archive, a dataset may well be in one of them.
  const waiting = (archived?.length === 0 && datasets?.slice(0, 3)) || [];
  const isTouch = useMedia("(pointer: coarse)");
  const phone = useMedia(PHONE);
  const addSamples = <AddSamples samples={samples} className="max-sm:mb-6 max-sm:w-full" />;
  return (
    <FileDrop page hint="Drop to begin" onFiles={take}>
      {!!archived?.length && (
        <p className="mb-6 text-body text-ink-2">
          {plural(archived.length, "project is", "projects are")} archived.{" "}
          <Link
            to="/projects?archived=1"
            className="text-accent-ink underline-offset-3 hover:underline"
          >
            Show {archived.length === 1 ? "it" : "them"}
          </Link>
        </p>
      )}
      {waiting.length > 0 && (
        <Section title="Not in a project yet" className="mb-10">
          <div className={CARDS(waiting.length)}>
            {waiting.map((d) => (
              <BigCard
                key={d.id}
                looks={d.covers}
                modality={mainKind(d)}
                title={d.name}
                note={
                  Object.keys(d.modalities).length === 1
                    ? items(d.item_count, mainKind(d)!)
                    : `${count(d.item_count)} items`
                }
              >
                <ButtonLink to={`/projects/new?dataset=${d.id}`} variant="primary" size="lg">
                  Start a project
                </ButtonLink>
                <ButtonLink to={`/datasets/${d.id}`} size="lg">
                  Look at it
                </ButtonLink>
              </BigCard>
            ))}
          </div>
        </Section>
      )}
      <section className="grid min-h-[22rem] place-items-center rounded-lg border-2 border-line-2 border-dashed px-5 py-8 text-center sm:py-12 sm:min-h-[25rem]">
        {isTaking ? (
          <p className="flex items-center gap-3 font-[600] text-heading" role="status">
            <Spinner className="size-6 text-accent" /> Looking at the files
          </p>
        ) : (
          <div className="flex w-full flex-col items-center">
            <h2 className="max-w-[19ch] text-balance font-[640] text-title sm:text-display">
              {isTouch ? "Begin with what you want to label" : "Drop what you want to label"}
            </h2>
            <p className="mt-3 max-w-[50ch] text-pretty text-ink-2 text-reading">
              Images, videos, recordings, texts, Word files, tables, PDFs or point clouds
              {!isTouch && ", also whole folders"}.
            </p>
            <FileButtons
              onFiles={take}
              className="mt-7 flex flex-wrap justify-center gap-2 max-sm:w-full max-sm:flex-col"
            />
            <div className="mt-6 flex flex-wrap justify-center gap-x-5 gap-y-1 text-body">
              <Way to="/datasets?new=1">From a bucket or the web</Way>
              <Way to="/projects/import">Bring a project from another tool</Way>
            </div>
          </div>
        )}
      </section>
      {problem && (
        <Notice tone="bad" title="Nothing here can be labeled" className="mt-5">
          {problem}
        </Notice>
      )}
      {samples?.length !== 0 && (
        <Section
          title="Or try it with samples first"
          description={ABOUT_SAMPLES}
          actions={!phone && addSamples}
          className="mt-12"
        >
          {phone && addSamples}
          <SampleTiles samples={samples} />
        </Section>
      )}
    </FileDrop>
  );
}

const Way = ({ to, children }: { to: string; children: string }) => (
  <ButtonLink to={to} variant="ghost" size="sm">
    {children}
    <ArrowRight className="size-3.5" aria-hidden />
  </ButtonLink>
);
