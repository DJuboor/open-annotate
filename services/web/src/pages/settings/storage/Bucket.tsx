import { useNavigate, useParams } from "react-router";
import { ApiError, api, refresh } from "@/api/client";
import { plural } from "@/lib/format";
import { useLeaving } from "@/lib/leave";
import { useOrg } from "@/shell/me";
import {
  Button,
  Cover,
  confirm,
  LoadError,
  Notice,
  SaveBar,
  Skeleton,
  toast,
  toastError,
  Waiting,
} from "@/ui";
import { Danger, Row, Rows, SettingsPage } from "../parts";
import { STORES } from "./access";
import { BucketCheck, useBucketCheck } from "./BucketCheck";
import {
  AccessFields,
  type Connection,
  Part,
  PlaceFields,
  ProxySwitch,
  storeOf,
  useBucketForm,
} from "./form";
import { NewBucket } from "./NewBucket";

const BACK = { to: "/settings/storage", label: "Storage" };

/** One connected bucket: whether it works, what reads from it, and how we get in. */
export default function Bucket() {
  const { connectionId = "" } = useParams();
  const org = useOrg();
  const { data, error, refetch } = api.useQuery("get", "/orgs/{org_id}/storage", {
    params: { path: { org_id: org.id } },
  });
  if (connectionId === "new") return <NewBucket connections={data} />;
  const connection = data?.find((b) => b.id === connectionId);
  if (connection) return <Connected key={connectionId} connection={connection} />;
  return (
    <SettingsPage title="Bucket" back={BACK}>
      {data || error ? (
        <LoadError
          error={data ? new ApiError(404, "not_found", "Not found") : error}
          retry={refetch}
        />
      ) : (
        <Waiting>
          <Skeleton className="h-80 max-w-2xl" />
        </Waiting>
      )}
    </SettingsPage>
  );
}

function Connected({ connection }: { connection: Connection }) {
  const store = storeOf(connection);
  const form = useBucketForm(connection);
  const checked = useBucketCheck(connection.id, form.saves);
  useLeaving(form.changed ? "Your changes to this connection are not saved." : null);
  const where = `${connection.bucket}${connection.prefix && `/${connection.prefix.replace(/\/$/, "")}`}`;
  return (
    <SettingsPage
      title={connection.name}
      back={BACK}
      state={`${checked.isFetching ? "Checking" : checked.works ? "Works" : "Does not work yet"}: ${where}, ${STORES[store].name}.`}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const top = e.currentTarget;
          // What the check finds stands above the fields.
          form.save().then(
            () => top.scrollIntoView({ behavior: "smooth", block: "start" }),
            () => {},
          );
        }}
      >
        <BucketCheck
          checked={checked}
          bucket={connection.bucket}
          store={store}
          onProxy={() => void form.save({ proxy: true }).catch(() => {})}
        />
        <Readers connection={connection} />
        <Part title="Where the files are">
          <PlaceFields form={form} />
        </Part>
        <Part title="How OpenAnnotate gets in">
          <AccessFields form={form} />
        </Part>
        <Part title="How files reach the browser">
          <ProxySwitch form={form} />
        </Part>
        {form.elsewhere && (
          <Notice tone="bad" className="mt-8">
            {form.elsewhere}
          </Notice>
        )}
        <SaveBar
          show={form.changed}
          saving={form.isPending}
          onDiscard={form.discard}
          action="Save and check"
        />
      </form>
      <Disconnect connection={connection} />
    </SettingsPage>
  );
}

/** The datasets with files in the bucket. */
function Readers({ connection }: { connection: Connection }) {
  const org = useOrg();
  const { data } = api.useQuery("get", "/orgs/{org_id}/datasets", {
    params: { path: { org_id: org.id } },
  });
  const datasets = data?.filter((d) => d.storage_connection_id === connection.id) ?? [];
  if (!datasets.length) return null;
  return (
    <section className="mt-12">
      <h2 className="mb-2 font-[620] text-heading">
        {plural(datasets.length, "dataset reads", "datasets read")} from it
      </h2>
      <Rows label="Datasets that read from this bucket">
        {datasets.map((d) => (
          <Row
            key={d.id}
            to={`/datasets/${d.id}`}
            picture={<Cover looks={d.covers} room={1} className="h-11 w-16 rounded-sm" />}
            title={d.name}
            note={plural(d.item_count, "item")}
          />
        ))}
      </Rows>
    </section>
  );
}

function Disconnect({ connection }: { connection: Connection }) {
  const go = useNavigate();
  const remove = api.useMutation("delete", "/storage/{storage_connection_id}", {
    onSuccess: async () => {
      go("/settings/storage");
      toast(`${connection.name} is disconnected`);
      await refresh("/orgs/{org_id}/storage");
    },
    onError: toastError,
  });
  const count = connection.dataset_count;
  async function ask() {
    const yes = await confirm({
      title: `Disconnect ${connection.name}?`,
      body: "The stored credentials are deleted. The bucket and its files stay.",
      action: "Disconnect",
      danger: true,
    });
    if (yes) remove.mutate({ params: { path: { storage_connection_id: connection.id } } });
  }
  return (
    <Danger
      title="Disconnect"
      action={
        <Button className="text-bad" disabled={count > 0} loading={remove.isPending} onClick={ask}>
          Disconnect…
        </Button>
      }
    >
      {count
        ? `${plural(count, "dataset reads", "datasets read")} files from here. Delete ${count === 1 ? "it" : "them"} first.`
        : "No dataset reads from it. The stored credentials are deleted, and the files in the bucket stay as they are."}
    </Danger>
  );
}
