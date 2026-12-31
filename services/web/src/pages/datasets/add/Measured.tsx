/** Tables that are measurements over time, each one recording, and the way back when they are not. */
import { useState } from "react";
import { bytes } from "@/lib/format";
import { useOrg } from "@/shell/me";
import { Button, Field, Input, messageOf, Notice, TextButton } from "@/ui";
import type { Outgoing } from "../uploads";
import { kindsIn } from "../words";
import { begin } from "./intake";

/** Asks how often values were measured when no column says it. */
export function RateField({
  value,
  onChange,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  className?: string;
}) {
  return (
    <Field
      label="Samples a second"
      optional
      hint="For tables without a column that says when the values were measured. Without this number, their rows are counted."
      className={className}
    >
      <Input
        value={value}
        onChange={(e) => onChange(e.target.value.replace(",", "."))}
        inputMode="decimal"
        placeholder="100"
        className="max-w-32"
      />
    </Field>
  );
}

/** Files as time series, with the number of samples a second when somebody gave one. */
export const asSeries = (files: Outgoing[], rate = ""): Outgoing[] =>
  files.map((f) => ({
    ...f,
    modality: "series" as const,
    ...(Number(rate) > 0 && { metadata: { rate: Number(rate) } }),
  }));

/** Makes a dataset of recordings from tables that were dropped where there is none yet. */
export function NewFromMeasured({
  files,
  hasTime,
  onDataset,
  onRows,
  onCancel,
}: {
  files: Outgoing[];
  hasTime: boolean;
  onDataset: (datasetId: string) => void;
  onRows: () => void;
  onCancel: () => void;
}) {
  const org = useOrg();
  const [rate, setRate] = useState("");
  const [isMaking, setMaking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const start = async () => {
    setMaking(true);
    try {
      onDataset(await begin(org.id, asSeries(files, hasTime ? "" : rate), { modality: "series" }));
    } catch (error) {
      setProblem(messageOf(error));
      setMaking(false);
    }
  };
  const [first] = files;
  return (
    <div className="space-y-5">
      <div>
        <h3 className="num font-[620] text-heading">{kindsIn({ series: files.length })}</h3>
        <p className="text-pretty text-body text-ink-2">
          {files.length === 1
            ? `${first!.path}, ${bytes(first!.file.size)}. It is one recording with a row for each moment.`
            : "Each file is one recording with a row for each moment."}{" "}
          <TextButton onClick={onRows}>Import rows as items instead</TextButton>
        </p>
      </div>
      {!hasTime && <RateField value={rate} onChange={setRate} className="max-w-md" />}
      {problem && <Notice tone="bad">{problem}</Notice>}
      <div className="flex gap-2 max-sm:flex-col">
        <Button size="lg" variant="primary" loading={isMaking} onClick={() => void start()}>
          {files.length === 1 ? "Use this recording" : `Use these ${files.length} recordings`}
        </Button>
        <Button size="lg" variant="ghost" onClick={onCancel}>
          Choose something else
        </Button>
      </div>
    </div>
  );
}
