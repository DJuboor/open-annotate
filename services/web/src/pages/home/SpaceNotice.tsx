import { api } from "@/api/client";
import { Notice, OutsideLink } from "@/ui";

/** In a Space of Hugging Face without a storage bucket, a restart deletes all work. */
export function SpaceNotice() {
  const { data } = api.useQuery("get", "/auth/status");
  const space = data?.space;
  if (!space || space.keeps_data) return null;
  return (
    <Notice
      tone="warn"
      className="mb-8"
      title="Everything here is deleted when this Space restarts"
      action={
        <OutsideLink href={space.settings_url} size="sm">
          Settings of the Space
        </OutsideLink>
      }
    >
      It restarts after 48 hours without visitors, and whenever it is changed. To keep your work,
      attach a storage bucket at /data. That restarts the Space as well, so do it before you begin.
    </Notice>
  );
}
