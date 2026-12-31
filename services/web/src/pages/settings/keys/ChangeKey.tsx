import { useState } from "react";
import { api, refresh, type Schemas } from "@/api/client";
import { Button, Dialog, Notice } from "@/ui";
import { KeyRights, useOpensAll } from "./KeyRights";

/** Gives a key another role or other projects, so that nobody has to replace it for that. */
export function ChangeKey({
  apiKey,
  onClose,
}: {
  apiKey: Schemas["ApiKeyOut"];
  onClose: () => void;
}) {
  const [role, setRole] = useState(apiKey.role);
  const [projectIds, setProjectIds] = useState(apiKey.project_ids);
  const opensAll = useOpensAll(role);
  const change = api.useMutation("patch", "/api-keys/{api_key_id}", {
    onSuccess: async () => {
      await refresh("/orgs/{org_id}/api-keys", "/orgs/{org_id}/members");
      onClose();
    },
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`What ${apiKey.name} may do`}
      description="The key itself stays the same, so programs need no new one."
      onSubmit={() =>
        change.mutate({
          params: { path: { api_key_id: apiKey.id } },
          body: { role, project_ids: opensAll ? [] : projectIds },
        })
      }
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" loading={change.isPending}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <KeyRights
          role={role}
          setRole={setRole}
          projectIds={projectIds}
          setProjectIds={setProjectIds}
        />
        {change.error && <Notice tone="bad">{change.error.message}</Notice>}
      </div>
    </Dialog>
  );
}
