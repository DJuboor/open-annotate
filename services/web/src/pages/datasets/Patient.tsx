/** What happens to EDF files, which say who was measured, where and on which day. */
import { api, refresh } from "@/api/client";
import { Setting, Switch, TextButton, toastError } from "@/ui";
import type { Dataset } from "./words";

export const EDF = /\.(edf|bdf)$/i;

function useKeepDates({ id }: Dataset) {
  const save = api.useMutation("patch", "/datasets/{dataset_id}", {
    onSuccess: () => refresh("/datasets/{dataset_id}"),
    onError: toastError,
  });
  return {
    isPending: save.isPending,
    set: (keep_dates: boolean) =>
      save.mutate({ params: { path: { dataset_id: id } }, body: { keep_dates } }),
  };
}

/** Said before the files are sent, where the day can still be kept. */
export function PatientNote({ dataset }: { dataset: Dataset }) {
  const days = useKeepDates(dataset);
  return (
    <>
      EDF files lose the name of the patient, the birth date and the hospital as soon as they are
      here.{" "}
      {dataset.keep_dates
        ? "The day and the time of the recording stay."
        : "The day becomes January 1, 1985, and the time of day stays."}{" "}
      <TextButton disabled={days.isPending} onClick={() => days.set(!dataset.keep_dates)}>
        {dataset.keep_dates ? "Take out the day as well" : "Keep the day"}
      </TextButton>
    </>
  );
}

export function KeepDates({ dataset }: { dataset: Dataset }) {
  const days = useKeepDates(dataset);
  return (
    <Setting
      title="Days of EDF recordings"
      description="Uploaded EDF files lose the name of the patient, the birth date and the hospital. Without this, the day becomes January 1, 1985. It counts for files that are added from now on. Files in a connected bucket are never changed."
    >
      <Switch
        aria-label="Keep the days of EDF recordings"
        checked={dataset.keep_dates}
        disabled={days.isPending}
        onChange={days.set}
      />
    </Setting>
  );
}
