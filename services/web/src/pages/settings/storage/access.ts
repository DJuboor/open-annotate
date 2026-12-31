/** What to enter at each cloud so that OpenAnnotate can read one bucket and nothing else. */

export type Store = "s3" | "compatible" | "gcs" | "azure";

export const STORES: Record<Store, { name: string; place: string }> = {
  s3: { name: "Amazon S3", place: "Bucket" },
  compatible: { name: "S3-compatible", place: "Bucket" },
  gcs: { name: "Google Cloud Storage", place: "Bucket" },
  azure: { name: "Azure Blob Storage", place: "Container" },
};

/** "/train//night" → "train/night/", as the server stores it. */
export const folderOf = (prefix: string): string =>
  prefix
    .split("/")
    .filter(Boolean)
    .map((part) => `${part}/`)
    .join("");

/** "s3://photos/train" → the bucket photos and the folder train, for people who paste an address. */
export function placeIn(text: string): { bucket: string; prefix?: string } {
  const [bucket = "", ...folders] = text
    .trim()
    .replace(/^\w+:\/\//, "")
    .split("/");
  const prefix = folders.filter(Boolean).join("/");
  return prefix ? { bucket, prefix } : { bucket };
}

/** The IAM policy that allows listing and reading a bucket, or one folder of it. */
export function s3Policy(bucket: string, prefix: string): string {
  const arn = `arn:aws:s3:::${bucket || "BUCKET"}`;
  const folder = folderOf(prefix);
  return JSON.stringify(
    {
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Action: "s3:ListBucket",
          Resource: arn,
          ...(folder && { Condition: { StringLike: { "s3:prefix": `${folder}*` } } }),
        },
        { Effect: "Allow", Action: "s3:GetObject", Resource: `${arn}/${folder}*` },
      ],
    },
    null,
    2,
  );
}

/** The address of the service account in a key file, or null while the text is not one. */
export function serviceAccountIn(key: string): string | null {
  try {
    const found = JSON.parse(key).client_email;
    return typeof found === "string" ? found : null;
  } catch {
    return null;
  }
}

export const gcsGrant = (bucket: string, account: string | null): string =>
  `gcloud storage buckets add-iam-policy-binding gs://${bucket || "BUCKET"} \\
  --member="serviceAccount:${account ?? "ACCOUNT@PROJECT.iam.gserviceaccount.com"}" \\
  --role="roles/storage.objectViewer"`;

export function azureGrant(account: string, container: string): string {
  const end = new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10);
  return `az storage container generate-sas --account-name ${account || "ACCOUNT"} \\
  --name ${container || "CONTAINER"} --permissions rl --expiry ${end} \\
  --https-only --output tsv`;
}

/** Where the rule goes that lets browsers read from the bucket. */
export const CORS_PLACE: Record<Store, string> = {
  s3: "In the AWS console, open the bucket, then Permissions, then Cross-origin resource sharing (CORS), and paste this:",
  compatible: "Set this as the CORS configuration of the bucket in your store:",
  gcs: "Save this as cors.json, then run gcloud storage buckets update gs://BUCKET --cors-file=cors.json",
  azure:
    "In the Azure portal, open the storage account, then Settings, then Resource sharing (CORS), then Blob service, and enter these values:",
};
