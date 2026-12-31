import { useState } from "react";
import { useNavigate } from "react-router";
import { ApiError, api, refresh, type Schemas } from "@/api/client";
import { useOrg } from "@/shell/me";
import { Button, Code, CopyField, Dialog, Notice } from "@/ui";
import { WebhookFields, type WebhookValues } from "./form";

/** Adds a webhook, then shows its secret once. */
export function NewWebhook({ onClose }: { onClose: () => void }) {
  const org = useOrg();
  const [values, setValues] = useState<WebhookValues>({
    url: "",
    events: ["export.ready"],
    project_id: null,
  });
  const create = api.useMutation("post", "/orgs/{org_id}/webhooks", {
    onSuccess: () => refresh("/orgs/{org_id}/webhooks"),
  });
  if (create.data) return <Secret webhook={create.data} />;
  const problem = create.error instanceof ApiError ? create.error : null;
  const urlError = problem?.field("url");
  return (
    <Dialog
      open
      size="md"
      onOpenChange={(open) => !open && onClose()}
      title="New webhook"
      onSubmit={() =>
        create.mutate({
          params: { path: { org_id: org.id } },
          body: { ...values, url: values.url.trim(), enabled: true },
        })
      }
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            type="submit"
            variant="primary"
            disabled={!values.url.trim() || !values.events.length}
            loading={create.isPending}
          >
            Create webhook
          </Button>
        </>
      }
    >
      <WebhookFields values={values} onChange={setValues} urlError={urlError} />
      {problem && !urlError && (
        <Notice tone="bad" className="mt-4">
          {problem.message}
        </Notice>
      )}
    </Dialog>
  );
}

function Secret({ webhook }: { webhook: Schemas["WebhookOut"] }) {
  const go = useNavigate();
  const [copied, setCopied] = useState(false);
  const done = () => go(`/settings/webhooks/${webhook.id}`);
  return (
    <Dialog
      open
      size="md"
      stays={!copied}
      onOpenChange={(open) => !open && done()}
      title="Copy the signing secret now"
      description="Every message is signed with it, so your program can tell that a message is from here. It is shown only this once."
      footer={
        <Button variant="primary" onClick={done}>
          Done
        </Button>
      }
    >
      <div className="space-y-4">
        <CopyField
          value={webhook.secret ?? ""}
          label="Copy secret"
          onCopied={() => setCopied(true)}
        />
        <div>
          <p className="mb-1.5 text-ink-2 text-small">Check each message like this, in Python:</p>
          <Code>{VERIFY}</Code>
        </div>
      </div>
    </Dialog>
  );
}

export const VERIFY = `import hashlib, hmac, os, time

SECRET = os.environ["WEBHOOK_SECRET"].encode()

# body: the request as it arrived, in bytes
# header: OpenAnnotate-Signature
def is_genuine(body, header):
    sent = dict(p.split("=", 1) for p in header.split(","))
    signed = sent["t"].encode() + b"." + body
    right = hmac.new(SECRET, signed, hashlib.sha256)
    fresh = abs(time.time() - int(sent["t"])) < 300
    same = hmac.compare_digest(right.hexdigest(), sent["v1"])
    return fresh and same`;
