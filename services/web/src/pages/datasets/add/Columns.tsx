/** What each column of a table becomes, with examples, and a way to change it. */
import { Select } from "@/ui";
import type { ImportPreview } from "./Result";

const NAMES: Record<string, string> = {
  text: "Text to label",
  messages: "Messages of a chat",
  prompt: "Question or prompt",
  system: "Instructions for the model",
  response: "Response",
  responses: "Several responses",
  response_a: "First response",
  response_b: "Second response",
  chosen: "Better response",
  rejected: "Worse response",
  tools: "Tools the model could call",
  context: "Retrieved documents",
  reference: "Reference answer",
  rubric: "Criteria for the responses",
  image: "Image",
  audio: "Audio",
  video: "Video",
  document: "PDF",
  url: "Address of a file",
  conversation: "Conversation it is part of",
  speaker: "Who says it",
  id: "Name of the item",
  tags: "Tags",
  metadata: "Metadata",
};
/** What a column can be in a table about items that are there. */
const ABOUT = ["id", "tags", "metadata"];

export function Columns({
  preview,
  onChange,
}: {
  preview: ImportPreview;
  /** Says which column holds what, and with "" that none holds what one was taken for. */
  onChange: (columns: Record<string, string>) => void;
}) {
  const now = Object.fromEntries(
    preview.columns.filter((c) => c.becomes in NAMES).map((c) => [c.becomes, c.name]),
  );
  const { metadata: _, ...given } = now;
  const isAbout = preview.rows_are === "descriptions";
  const choices = Object.entries(NAMES)
    .filter(([value]) => !isAbout || ABOUT.includes(value))
    .map(([value, label]) => ({ value, label }));
  const change = (column: string, becomes: string) => {
    const next = Object.fromEntries(
      Object.entries(given).map(([field, c]) => [field, c === column ? "" : c]),
    );
    onChange(becomes === "metadata" ? next : { ...next, [becomes]: column });
  };
  const named = preview.columns.find((c) => c.becomes === "id")?.name;
  const example = preview.items[0]?.key;
  return (
    <>
      <div className="overflow-x-auto rounded-md bg-pressed/60">
        <table className="w-full text-left sm:min-w-[36rem] text-small">
          <thead className="text-ink-3 text-small">
            <tr className="border-b">
              <th className="w-1/4 px-4 py-2 font-[560]">Column</th>
              <th className="px-4 py-2 font-[560] max-sm:hidden">Examples</th>
              <th className="px-4 py-2 font-[560] sm:w-56">Becomes</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {preview.columns.map((column) => (
              <tr key={column.name}>
                <td className="max-w-40 truncate px-4 py-2 font-[560]" title={column.name}>
                  {column.name}
                  <span className="block truncate font-normal text-ink-2 sm:hidden">
                    {column.examples[0]}
                  </span>
                </td>
                <td className="max-w-0 truncate px-4 py-2 text-ink-2 max-sm:hidden">
                  {column.examples.join(" · ") || <span className="text-ink-3">Empty</span>}
                </td>
                <td className="px-4 py-1.5">
                  <Select
                    size="sm"
                    aria-label={`What ${column.name} becomes`}
                    value={column.becomes}
                    onChange={(becomes) => change(column.name, becomes)}
                    options={
                      column.becomes in NAMES
                        ? choices
                        : [{ value: column.becomes, label: "Nothing" }, ...choices]
                    }
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {example && !given.conversation && !isAbout && (
        <p className="text-pretty text-body text-ink-2 [overflow-wrap:anywhere]">
          {named
            ? `The column ${named} gives the items their names, such as “${example}”.`
            : `No column gives the items their names, so the first one is called “${example}”. If a column has better ones, let it become “${NAMES.id}”.`}
        </p>
      )}
    </>
  );
}
