/** The dataset that the address names, for all pages below /datasets/:datasetId. */
import { Plus } from "lucide-react";
import { createContext, use } from "react";
import { Outlet, useParams } from "react-router";
import { useAddress } from "@/lib/address";
import { WithBar } from "@/shell/bar";
import { useCan } from "@/shell/me";
import { Button, Cover, LoadError, NamedAbove, Page, Skeleton, Waiting } from "@/ui";
import { AddData, OTHERS } from "./add/AddData";
import { NoAccess } from "./Datasets";
import { useDataset } from "./data";
import { type Dataset, mainKind } from "./words";

const DatasetContext = createContext<Dataset | null>(null);

export function useThisDataset(): Dataset {
  const dataset = use(DatasetContext);
  if (!dataset) throw new Error("useThisDataset works only on pages of a dataset");
  return dataset;
}

export default function DatasetLayout() {
  const { datasetId = "" } = useParams();
  return useCan("data.read") ? <Known key={datasetId} datasetId={datasetId} /> : <NoAccess />;
}

function Known({ datasetId }: { datasetId: string }) {
  const canWrite = useCan("data.write");
  const { one, set } = useAddress();
  const { data: dataset, error, refetch } = useDataset(datasetId, 5000);
  const way = one("add");
  const add = (to: string | null) => set({ add: to, item: null }, { push: true });
  if (error && !dataset) return <LoadError error={error} retry={refetch} className="pt-32" />;
  if (!dataset) {
    return (
      <Waiting>
        <div className="space-y-6 px-4 pt-6 sm:px-6">
          <Skeleton className="h-9 w-80" />
          <Skeleton className="h-96 w-full rounded-lg" />
        </div>
      </Waiting>
    );
  }
  const at = `/datasets/${datasetId}`;
  const other = OTHERS.find((w) => w.id === way);
  return (
    <WithBar
      back={{ to: "/datasets", label: "All datasets" }}
      to={at}
      name={dataset.name}
      cover={
        <Cover
          looks={dataset.covers}
          modality={mainKind(dataset)}
          room={1}
          className="size-9 rounded-sm"
        />
      }
      tabs={[
        { to: at, label: "Explore", end: true },
        { to: `${at}/duplicates`, label: "Duplicates" },
        canWrite && { to: `${at}/settings`, label: "Settings" },
      ]}
      action={
        canWrite &&
        !way &&
        dataset.item_count > 0 && (
          <Button variant="primary" icon={Plus} onClick={() => add("files")}>
            Add data
          </Button>
        )
      }
    >
      <DatasetContext value={dataset}>
        {canWrite && way ? (
          <Page
            title={other?.name ?? "Add data"}
            about={other?.hint}
            back={other ? { to: `${at}?add=files`, label: "Add data" } : { to: at, label: "Data" }}
          >
            <AddData
              dataset={dataset}
              way={other?.id ?? "files"}
              onWay={(to) => set({ add: to })}
            />
          </Page>
        ) : (
          <NamedAbove value={true}>
            <Outlet />
          </NamedAbove>
        )}
      </DatasetContext>
    </WithBar>
  );
}
