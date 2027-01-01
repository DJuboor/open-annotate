/** The same steps for programs, with the addresses of this project filled in. */
import { Link } from "react-router";
import { useProject } from "@/shell/project";
import { Code } from "@/ui";
import { Disclosure } from "../Disclosure";
import { hasObjects, leastSure } from "./words";

const finish = (
  run: string,
): string => `# 2. How often do people agree with a run, and from which threshold on is that enough?
found = api.get("/first-pass", params={
    "origin": "${run}",
    "goal": 0.95,
}).raise_for_status().json()
best = found["best"]  # None as long as no threshold is certain to reach the goal

# 3. Let it finish what it is sure enough of. People keep checking 5 of 100.
if best:
    api.post("/suggestions/accept", json={
        "origin": found["origin"],
        "min_confidence": best["threshold"],
        "blind_percent": 5,
        "goal": 0.95,
    }).raise_for_status()`;

/** Things to mark: nobody finishes them without looking, so there is only how good it is. */
const measure = (
  run: string,
): string => `# 2. How much of what people marked does it find, and how much of what it marked is right?
found = api.get("/evaluation", params={
    "origin": "${run}",
    "min_confidence": 0.5,
}).raise_for_status().json()
for c in found["classes"]:
    print(c["name"], c["recall"], c["precision"])`;

export function FromCode({ modelId, origin }: { modelId?: string; origin?: string }) {
  const project = useProject();
  const run = origin?.replaceAll('"', '\\"') ?? "ORIGIN OF THE RUN";
  const code = `import os, httpx

api = httpx.Client(
    base_url="${window.location.origin}/api/v1/projects/${project.id}",
    headers={"Authorization": f"Bearer {os.environ['OPENANNOTATE_API_KEY']}"},
)

# 1. Let the model answer 300 random items. People get them next, without its answers.
job = api.post("/suggestions", json={
    "model_connection_id": "${modelId ?? "ID OF THE MODEL"}",
    "limit": 300,
    "compare": True,
${leastSure(project) === null ? "" : '    "min_confidence": 0,\n'}}).raise_for_status().json()
# GET /api/v1/jobs/{id} says how far it is. In the end, result.origin is the name of the run.

${hasObjects(project) ? measure(run) : finish(run)}`;
  return (
    <Disclosure title="Do this from code" className="mt-10">
      <p className="mb-3 text-ink-2 text-small">
        Needs a key from{" "}
        <Link to="/settings/api-keys" className="text-accent-ink hover:underline">
          API keys
        </Link>
        .
      </p>
      <Code>{code}</Code>
    </Disclosure>
  );
}
