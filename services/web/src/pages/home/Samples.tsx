/** The sample projects: what they look like, each to add with a click, and the button for all. */
import { Plus } from "lucide-react";
import { type ComponentProps, useState } from "react";
import { useNavigate } from "react-router";
import { api, refresh, type Schemas } from "@/api/client";
import { plural } from "@/lib/format";
import { TileSkeletons } from "@/pages/projects/Tile";
import { items } from "@/pages/projects/workflow";
import { useOrg } from "@/shell/me";
import { Button, Cover, Dialog, toastError, Waiting } from "@/ui";

export const ABOUT_SAMPLES =
  "Real data with suggestions of a model and known answers. Label a few, then delete the projects.";

type Shown = { samples: Schemas["SampleOut"][] | undefined; onAdded?: () => void };

export const useSamples = () => api.useQuery("get", "/samples").data;

/** Adds samples in the background. Home shows how far that is, and the projects when they arrive. */
function useAdding(onAdded?: () => void) {
  const org_id = useOrg().id;
  const { mutate, isPending } = api.useMutation("post", "/orgs/{org_id}/samples", {
    onSuccess: async () => {
      await refresh("/orgs/{org_id}/jobs");
      onAdded?.();
    },
    onError: toastError,
  });
  const add = (sample_ids: string[]) =>
    mutate({ params: { path: { org_id } }, body: { sample_ids } });
  return { add, isPending };
}

export function AddSamples({
  samples,
  onAdded,
  ...props
}: Shown & Pick<ComponentProps<typeof Button>, "className" | "variant">) {
  const { add, isPending } = useAdding(onAdded);
  return (
    <Button
      disabled={!samples}
      loading={isPending}
      {...props}
      onClick={() => add(samples?.map((s) => s.id) ?? [])}
    >
      {samples ? `Add ${plural(samples.length, "sample project")}` : "Add sample projects"}
    </Button>
  );
}

export function SampleTiles({ samples, onAdded }: Shown) {
  const { add, isPending } = useAdding(onAdded);
  if (!samples)
    return (
      <Waiting>
        <TileSkeletons count={4} />
      </Waiting>
    );
  return (
    <ul className="grid grid-cols-2 gap-x-4 gap-y-7 sm:gap-x-6 md:grid-cols-3 xl:grid-cols-4">
      {samples.map((s, i) => (
        <li
          key={s.id}
          className="group relative min-w-0 animate-rise"
          style={{ animationDelay: `${i * 35}ms` }}
        >
          <div className="relative">
            <Cover
              looks={s.covers}
              modality={s.modality}
              className="aspect-3/2 w-full rounded-md transition-[scale,box-shadow] duration-400 group-hover:shadow-pop sm:group-hover:scale-[1.015]"
            />
            <span
              aria-hidden
              className="absolute right-2.5 bottom-2.5 flex items-center gap-1 rounded-full bg-raised py-1 pr-3 pl-2 font-[600] text-small opacity-0 shadow-card transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
            >
              <Plus className="size-3.5" /> Add
            </span>
          </div>
          <h3 className="mt-3 text-pretty font-[600] text-body">
            <button
              type="button"
              aria-label={`Add ${s.name}`}
              disabled={isPending}
              onClick={() => add([s.id])}
              className="text-left after:absolute after:inset-0 after:rounded-md"
            >
              {s.name}
            </button>
          </h3>
          <p className="num text-ink-3 text-small">{items(s.item_count, s.modality)}</p>
          <p className="mt-1 text-pretty text-ink-2 text-small max-sm:hidden">{s.summary}</p>
        </li>
      ))}
    </ul>
  );
}

/** The same choice on another page, for those who have projects of their own already. */
export function SamplesButton() {
  const [isOpen, setOpen] = useState(false);
  const go = useNavigate();
  const samples = useSamples();
  if (samples?.length === 0) return null;
  return (
    <>
      <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>
        Sample projects
      </Button>
      <Dialog
        open={isOpen}
        onOpenChange={setOpen}
        size="lg"
        title="Sample projects"
        description={ABOUT_SAMPLES}
        footer={<AddSamples variant="primary" samples={samples} onAdded={() => go("/")} />}
      >
        <SampleTiles samples={samples} onAdded={() => go("/")} />
      </Dialog>
    </>
  );
}
