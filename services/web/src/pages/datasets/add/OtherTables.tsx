/** Tables that lay between files of another kind. Each can be opened as if it had come alone. */
import { listed, plural } from "@/lib/format";
import { type FoundFile, TextButton } from "@/ui";

const MOST = 3;

const nameOf = (table: FoundFile) => table.path.replace(/^.*\//, "");

export function OtherTables({
  tables,
  about = [],
  onOpen,
}: {
  tables: FoundFile[];
  /** Those that say something about the files. Nobody has to do anything about them. */
  about?: FoundFile[];
  onOpen: (table: FoundFile) => void;
}) {
  const hidden = tables.length - MOST;
  return (
    <>
      {about.length > 0 && (
        <p>
          What {listed(about.map(nameOf))} {about.length === 1 ? "says" : "say"} about these files
          comes in with them.
        </p>
      )}
      {tables.slice(0, MOST).map((table) => {
        const name = nameOf(table);
        const isArchive = /\.zip$/i.test(name);
        return (
          <p key={table.path}>
            {isArchive
              ? `${name} is an archive. What is in it can be items of its own.`
              : `${name} is a table. Its rows can be items of their own.`}{" "}
            <TextButton aria-label={`Open ${name}`} onClick={() => onOpen(table)}>
              Open {isArchive ? "the archive" : "the table"}
            </TextButton>
          </p>
        );
      })}
      {hidden > 0 && (
        <p>{plural(hidden, "more table is", "more tables are")} left out. Drop them alone.</p>
      )}
    </>
  );
}
