/** Changing many items at once. Large changes go on in the background. */
import { http, type Schemas } from "@/api/client";
import { saveFile } from "@/lib/save";
import { toast, toastError } from "@/ui";
import { refreshDuplicates, refreshItems } from "./data";
import { type Dataset, itemsOf, type Selection } from "./words";

type Edit = Omit<Schemas["ItemsEdit"], "items">;

/** Follows background work to its end. */
export async function finished(job: Schemas["JobOut"]): Promise<Schemas["JobOut"]> {
  let latest = job;
  while (latest.state === "queued" || latest.state === "running") {
    await new Promise((done) => setTimeout(done, 700));
    const { data } = await http.GET("/jobs/{job_id}", { params: { path: { job_id: job.id } } });
    latest = data!;
  }
  if (latest.state !== "succeeded") throw new Error(latest.error ?? "This was stopped");
  return latest;
}

/** Changes items, and returns how many and what takes it back. */
export async function changeItems(datasetId: string, items: Selection, edit: Edit) {
  const { data } = await http.POST("/datasets/{dataset_id}/items/edit", {
    params: { path: { dataset_id: datasetId } },
    body: { ...edit, items },
  });
  if (data!.job) await finished(data!.job);
  return { count: data!.count, undo: data!.undo ?? [] };
}

type Change = Schemas["ItemChange"];

/**
 * Changes items and says so, with an undo where there is one. `done` tells what happened, such as
 * "20 items tagged". `next` is offered beside the undo, and gets what that would take back.
 */
export async function editItems(
  datasetId: string,
  items: Selection,
  edit: Edit,
  done: (count: string) => string,
  next: { label: string; run: (undo: Change[]) => void }[] = [],
  /** What an edit before this one did to the same items. The undo takes back both. */
  before: Change[] = [],
): Promise<void> {
  try {
    const { count, undo } = await changeItems(datasetId, items, edit);
    const both = new Map(before.map((change) => [change.id, change]));
    for (const change of undo) {
      const { add_tags = [], remove_tags = [] } = both.get(change.id) ?? {};
      both.set(change.id, {
        ...change,
        add_tags: [...(change.add_tags ?? []), ...add_tags],
        remove_tags: [...(change.remove_tags ?? []), ...remove_tags],
      });
    }
    const back = [...both.values()];
    toast(done(itemsOf(count)), [
      ...(back.length ? [{ label: "Undo", run: () => void restore(datasetId, back) }] : []),
      ...next.map(({ label, run }) => ({ label, run: () => run(back) })),
    ]);
  } catch (error) {
    toastError(error);
  }
  await refreshItems();
}

/** Keeps all of a group of duplicates, for everybody and for good, and says so. */
export async function keepTogether(datasetId: string, itemIds: string[]): Promise<void> {
  const params = { path: { dataset_id: datasetId } };
  const { data } = await http.POST("/datasets/{dataset_id}/duplicates/keep", {
    params,
    body: { item_ids: itemIds },
  });
  const undo = async () => {
    try {
      const body = { items: data!.undo };
      await http.POST("/datasets/{dataset_id}/duplicates/unkeep", { params, body });
    } catch (error) {
      toastError(error);
    }
    await refreshDuplicates();
  };
  toast(`${itemsOf(itemIds.length)} stay and are not shown here again`, {
    label: "Undo",
    run: () => void undo(),
  });
  await refreshDuplicates();
}

/** Saves a list of items as a file that spreadsheets open. */
export async function saveList(dataset: Dataset, items: Selection, count: number): Promise<void> {
  // Shorter ones are there before anybody could read this.
  if (count > 20_000) toast(`The list of ${itemsOf(count)} is being written`);
  try {
    const { data } = await http.POST("/datasets/{dataset_id}/items/list.csv", {
      params: { path: { dataset_id: dataset.id } },
      body: items,
      parseAs: "blob",
    });
    saveFile(`${dataset.name}.csv`, data as Blob);
  } catch (error) {
    toastError(error);
  }
}

async function restore(datasetId: string, items: Change[]): Promise<void> {
  try {
    await http.POST("/datasets/{dataset_id}/items/restore", {
      params: { path: { dataset_id: datasetId } },
      body: { items },
    });
    toast(`${itemsOf(items.length)} as before`);
  } catch (error) {
    toastError(error);
  }
  await refreshItems();
}

export async function usageOf(datasetId: string, items: Selection) {
  const { data } = await http.POST("/datasets/{dataset_id}/items/usage", {
    params: { path: { dataset_id: datasetId } },
    body: items,
  });
  return data!;
}
