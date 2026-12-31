/** What an export would hold, before it is made: how much, what gets lost, and how it looks. */
import { useQuery } from "@tanstack/react-query";
import { CircleCheck, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { api, http } from "@/api/client";
import { cn } from "@/lib/cn";
import { bytes, count } from "@/lib/format";
import { isRunning } from "@/shell/Jobs";
import { useProject } from "@/shell/project";
import { Button, ButtonLink, Code, LoadError, Select, Skeleton, Waiting } from "@/ui";
import { things } from "../workflow";
import { type Format, labelsInWords, type Options } from "./formats";

type Found = ReturnType<typeof useExportPreview>;

export function useExportPreview(projectId: string, format: Format, options: Options, on: boolean) {
  return useQuery({
    queryKey: ["export-preview", projectId, format.id, options],
    enabled: on,
    queryFn: async ({ signal }) => {
      const { data } = await http.POST("/projects/{project_id}/exports/preview", {
        params: { path: { project_id: projectId } },
        body: { format: format.id, options },
        signal,
      });
      return data!;
    },
    // People come here from finishing tasks, and compare the numbers with what they did.
    staleTime: 0,
    placeholderData: (before) => before,
  });
}

const PATH = "/projects/{project_id}/exports";

/** The exports of a project, newest first. */
export const useExports = (projectId: string) =>
  api.useQuery(
    "get",
    PATH,
    { params: { path: { project_id: projectId } } },
    { refetchInterval: (q) => (q.state.data?.some((e) => isRunning(e.job)) ? 1000 : false) },
  );

/** What the items share, so that they can be kept together. */
export function useShared(projectId: string, format: Format, options: Options, on: boolean) {
  const { states, batch_ids, finished_since, finished_until, gold } = options;
  const which = { states, batch_ids, finished_since, finished_until, gold };
  return useQuery({
    queryKey: ["export-keep-together", projectId, which],
    enabled: on,
    queryFn: async ({ signal }) => {
      const { data } = await http.POST(`${PATH}/keep-together`, {
        params: { path: { project_id: projectId } },
        body: { format: format.id, options: which },
        signal,
      });
      return data!;
    },
    // People come here from finishing tasks, and compare the numbers with what they did.
    staleTime: 0,
    placeholderData: (before) => before,
  });
}

/** What each part holds, and whether val and test say something about new items. */
export function useSplits(projectId: string, format: Format, options: Options, on: boolean) {
  const { states, batch_ids, finished_since, finished_until, gold, splits, keep_together } =
    options;
  const which = { states, batch_ids, finished_since, finished_until, gold };
  const divided = { ...which, splits, keep_together };
  return useQuery({
    queryKey: ["export-splits", projectId, divided],
    enabled: on && !!splits?.length,
    queryFn: async ({ signal }) => {
      const { data } = await http.POST(`${PATH}/splits`, {
        params: { path: { project_id: projectId } },
        body: { format: format.id, options: divided },
        signal,
      });
      return data!;
    },
    // People come here from finishing tasks, and compare the numbers with what they did.
    staleTime: 0,
    placeholderData: (before) => before,
  });
}

/** How much it is, in one strong number. */
export function Amount({ found: { data, isPlaceholderData } }: { found: Found }) {
  const { modality, label_schema } = useProject();
  if (!data) {
    return (
      <Waiting>
        <Skeleton className="h-20 w-52" />
      </Waiting>
    );
  }
  return (
    <p aria-live="polite" className={cn("num", isPlaceholderData && "opacity-60")}>
      <span className="block font-[680] text-[4rem] leading-[0.9] tracking-[-0.05em] sm:text-[5.5rem]">
        {count(data.items)}
      </span>
      <span className="mt-3 block text-pretty font-[600] text-heading">
        {things(data.items, modality)}
        {data.items > 0 && (
          <>
            , {labelsInWords(data.labels, data.answers, label_schema)}
            {data.checked < data.items && ` in the first ${count(data.checked)}`}
            <span className="text-ink-3">, about {bytes(data.bytes)}</span>
          </>
        )}
      </span>
    </p>
  );
}

/** What the format cannot hold, and how its files begin. */
export function Preview({
  format,
  found: { data, error, refetch, isPlaceholderData },
  onSuggestions,
}: {
  format: Format;
  found: Found;
  /** Offered when nothing matches: labels of models for the tasks that nobody has labeled. */
  onSuggestions?: () => void;
}) {
  const project = useProject();
  const [name, setName] = useState("");
  if (error && !data) return <LoadError error={error} retry={refetch} />;
  if (!data) {
    return (
      <Waiting>
        <Skeleton className="h-72 w-full rounded-md" />
      </Waiting>
    );
  }
  if (!data.items) {
    return (
      <div>
        <h3 className="font-[620] text-heading">Nothing to export yet</h3>
        <p className="mt-1 max-w-[52ch] text-body text-ink-2">
          No task matches. Finish some, or choose tasks in other states.
        </p>
        <div className="mt-4 flex flex-wrap gap-2">
          {onSuggestions && <Button onClick={onSuggestions}>Export suggestions</Button>}
          <ButtonLink to={`/projects/${project.id}/tasks`}>Explore the data</ButtonLink>
        </div>
      </div>
    );
  }
  const file = data.files.find((f) => f.name === name) ?? data.files[0];
  return (
    <div
      className={cn("space-y-5", isPlaceholderData && "opacity-60 transition-opacity delay-150")}
    >
      {data.warnings.length ? (
        <section className="flex gap-2.5 text-body">
          <TriangleAlert className="mt-0.5 size-4.5 shrink-0 text-warn" aria-hidden />
          <div className="min-w-0">
            <h3 className="font-[600]">What changes in {format.name}</h3>
            <ul className="mt-1 space-y-1 text-ink-2">
              {data.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </div>
        </section>
      ) : (
        <p className="flex gap-2.5 text-body text-ink-2">
          <CircleCheck className="mt-0.5 size-4.5 shrink-0 text-good" aria-hidden />
          {data.checked < data.items
            ? `Every label of the first ${count(data.checked)} items has a place in this format.`
            : "Every label has a place in this format."}
        </p>
      )}
      {file && (
        <section>
          <div className="mb-2 flex items-center gap-3">
            <h3 className="min-w-0 flex-1 font-[600] text-body">How it begins</h3>
            <Select
              size="sm"
              aria-label="File to show"
              value={file.name}
              onChange={setName}
              options={data.files.map((f) => ({ value: f.name, label: f.name }))}
              className="w-auto max-w-[65%]"
            />
          </div>
          {file.rows ? (
            <Rows rows={file.rows} />
          ) : (
            <Code className="[&_pre]:max-h-[min(26rem,46dvh)] [&_pre]:overflow-auto [&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere]">
              {file.is_cut ? `${file.text}…` : file.text}
            </Code>
          )}
        </section>
      )}
    </div>
  );
}

/** The first rows of a workbook, as a spreadsheet shows them. */
function Rows({ rows: [names = [], ...rows] }: { rows: string[][] }) {
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, also without a mouse.
    <div tabIndex={0} className="max-h-[min(26rem,46dvh)] overflow-auto rounded-md bg-sunken">
      <table className="min-w-full text-left text-small">
        <thead className="text-ink-3">
          <tr>
            {names.map((name, i) => (
              <th key={i} className="sticky top-0 max-w-56 truncate bg-sunken px-3 py-2 font-[560]">
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {rows.map((row, n) => (
            <tr key={n}>
              {row.map((cell, i) => (
                <td key={i} title={cell} className="max-w-56 truncate px-3 py-2">
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
