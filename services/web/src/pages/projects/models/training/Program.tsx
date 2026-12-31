/** Asking a trained model from somebody's own program: what to copy, ready to run. */
import { useState } from "react";
import { Link } from "react-router";
import { Code, Segmented } from "@/ui";

const LANGUAGES = [
  { value: "curl", label: "curl" },
  { value: "python", label: "Python" },
] as const;

export function Program({ modelId }: { modelId: string }) {
  const [language, setLanguage] = useState<"curl" | "python">("curl");
  const address = `${window.location.origin}/api/v1/models/${modelId}/find`;
  const code = {
    curl: `curl ${address} \\
  -H "Authorization: Bearer $OPENANNOTATE_API_KEY" \\
  --data-binary @photo.jpg`,
    python: `import os, httpx

answer = httpx.post(
    "${address}",
    headers={"Authorization": f"Bearer {os.environ['OPENANNOTATE_API_KEY']}"},
    content=open("photo.jpg", "rb").read(),
    timeout=60,
).raise_for_status().json()

for found in answer["objects"]:
    x, y, width, height = found["box"]  # pixels
    print(found["class"], found["confidence"], x, y, width, height)`,
  };
  return (
    <div className="px-4 pb-5 sm:px-5">
      <Segmented
        aria-label="Language"
        className="mb-3"
        value={language}
        onChange={setLanguage}
        options={[...LANGUAGES]}
      />
      <Code>{code[language]}</Code>
      <p className="mt-3 max-w-[62ch] text-pretty text-ink-3 text-small">
        It needs a key from{" "}
        <Link to="/settings/api-keys" className="text-accent-ink hover:underline">
          API keys
        </Link>
        . The model runs on your model server, and nothing about the picture is kept.
      </p>
    </div>
  );
}
