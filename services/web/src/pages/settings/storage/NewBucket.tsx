import { useState } from "react";
import { useAddress } from "@/lib/address";
import { useLeaving } from "@/lib/leave";
import { Button, ButtonLink, Notice, Skeleton } from "@/ui";
import { StepPage } from "../../steps";
import { Choices } from "../parts";
import { STORES, type Store } from "./access";
import { BucketCheck, useBucketCheck } from "./BucketCheck";
import {
  AccessFields,
  type Connection,
  isPlaceWrong,
  PlaceFields,
  ProxySwitch,
  useBucketForm,
} from "./form";

const STEPS = ["Store", "Place", "Access", "Test"];
const ABOUT: Record<Store, string> = {
  s3: "Buckets in your AWS account",
  compatible: "MinIO, Cloudflare R2, Ceph and others with the same API",
  gcs: "Buckets in your Google Cloud project",
  azure: "Containers in an Azure storage account",
};
const PAGE = {
  title: "Connect a bucket",
  back: { to: "/settings/storage", label: "Storage" },
  steps: STEPS,
};

/** Connects a bucket step by step. Its id is in the address once it exists, for a reload. */
export function NewBucket({ connections }: { connections?: Connection[] }) {
  const { one, set } = useAddress();
  const id = one("bucket");
  const made = connections?.find((c) => c.id === id);
  if (id && !connections) {
    return (
      <StepPage {...PAGE} at={3} question="Does it work?">
        <Skeleton className="w-60" />
      </StepPage>
    );
  }
  return (
    <Questions
      key={made?.id ?? "new"}
      made={made}
      onMade={(connection) => set({ bucket: connection.id })}
    />
  );
}

function Questions({ made, onMade }: { made?: Connection; onMade: (made: Connection) => void }) {
  const [at, setAt] = useState(made ? 3 : 0);
  const form = useBucketForm(made);
  const { store } = form;
  const checked = useBucketCheck(made?.id, form.saves);
  useLeaving(form.changed ? "This connection is not saved." : null);

  async function connect() {
    try {
      const saved = await form.save();
      if (made) setAt(3);
      else onMade(saved);
    } catch (error) {
      // What is wrong stands at its field.
      if (isPlaceWrong(error)) setAt(1);
    }
  }
  /** A step can be opened when the ones before it are answered. */
  const mayOpen = (step: number) =>
    step === 0 ? !made : step < 3 ? step < 2 || form.hasPlace : !!made && !form.changed;
  /** Goes on to the keys, unless something is wrong with the place, which stands at its field. */
  const leavePlace = () =>
    void form.checkPlace().then(
      () => setAt(2),
      () => {},
    );
  const open = (step: number) => (at === 1 && step === 2 ? leavePlace() : setAt(step));
  const page = { ...PAGE, at, onStep: (step: number) => mayOpen(step) && open(step) };
  const problem = form.elsewhere && <Notice tone="bad">{form.elsewhere}</Notice>;

  if (at === 0) {
    return (
      <StepPage
        {...page}
        question="Where are your files?"
        description="They stay there. OpenAnnotate only reads them, and never copies, changes or deletes what is in your bucket."
        buttons={
          <Button size="lg" variant="primary" onClick={() => setAt(1)}>
            Continue
          </Button>
        }
      >
        <Choices
          label="Store"
          className="max-w-xl"
          value={store}
          onChange={form.setStore}
          options={Object.entries(STORES).map(([value, { name }]) => ({
            value: value as Store,
            title: name,
            note: ABOUT[value as Store],
          }))}
        />
      </StepPage>
    );
  }
  if (at === 1) {
    return (
      <StepPage
        {...page}
        question={`Which ${STORES[store].place.toLowerCase()} is it?`}
        buttons={
          <Button
            size="lg"
            variant="primary"
            disabled={!form.hasPlace}
            loading={form.isChecking}
            onClick={leavePlace}
          >
            Continue
          </Button>
        }
      >
        <div className="space-y-8">
          <PlaceFields form={form} />
          {problem}
        </div>
      </StepPage>
    );
  }
  if (at === 2) {
    return (
      <StepPage
        {...page}
        question="Let OpenAnnotate in"
        description="It needs to list and read files, and nothing else."
        buttons={
          <Button size="lg" variant="primary" loading={form.isPending} onClick={connect}>
            Connect and check
          </Button>
        }
      >
        <div className="space-y-8">
          <AccessFields form={form} />
          <ProxySwitch form={form} />
          {problem}
        </div>
      </StepPage>
    );
  }
  const { works, isFetching } = checked;
  return (
    <StepPage
      {...page}
      question={isFetching ? "Trying it" : works ? "It works" : "It does not work yet"}
      description={
        works
          ? `${made?.name} can be chosen as the source of a dataset now.`
          : isFetching
            ? undefined
            : "The connection is stored. Put right what is wrong below, or change what you entered."
      }
      buttons={
        works ? (
          <>
            <ButtonLink size="lg" to="/settings/storage">
              Done
            </ButtonLink>
            <ButtonLink size="lg" variant="primary" to="/datasets">
              Go to datasets
            </ButtonLink>
          </>
        ) : (
          <>
            <ButtonLink size="lg" to="/settings/storage">
              Finish later
            </ButtonLink>
            <Button
              size="lg"
              variant="primary"
              disabled={isFetching}
              onClick={() => setAt(checked.data?.wrong_place ? 1 : 2)}
            >
              {checked.data?.wrong_place ? "Change place" : "Change access"}
            </Button>
          </>
        )
      }
    >
      <BucketCheck
        checked={checked}
        bucket={made?.bucket ?? ""}
        store={store}
        onProxy={() => void form.save({ proxy: true }).catch(() => {})}
      />
      {problem}
    </StepPage>
  );
}
