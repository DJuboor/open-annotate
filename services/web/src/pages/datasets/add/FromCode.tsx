/** The same from a program, with this dataset filled in. */
import { Link } from "react-router";
import { useCan } from "@/shell/me";
import { Code } from "@/ui";
import { Intro, type WayProps } from "./AddData";

export function FromCode({ dataset }: WayProps) {
  const canMakeKeys = useCan("keys.manage");
  return (
    <div className="max-w-2xl">
      <Intro title="From code">
        For data that arrives regularly, or metadata that only a program knows.
      </Intro>
      <div className="space-y-5 text-body">
        <Step n={1} title="Install the package">
          <Code>pip install openannotate-sdk</Code>
        </Step>
        <Step n={2} title="Say where this installation is and who you are">
          <Code>{`export OPENANNOTATE_URL=${window.location.origin}\nexport OPENANNOTATE_API_KEY=your-key`}</Code>
          <p className="mt-2 text-ink-2 text-small">
            {canMakeKeys ? (
              <>
                You make a key in{" "}
                <Link
                  to="/settings/api-keys"
                  className="text-accent-ink underline underline-offset-2"
                >
                  Settings
                </Link>
                .
              </>
            ) : (
              "An administrator makes keys in Settings."
            )}
          </p>
        </Step>
        <Step n={3} title={`Add a folder to ${dataset.name}`}>
          <Code>{`import openannotate as oa\n\noa.Client().datasets.get("${dataset.id}").add("folder/")`}</Code>
        </Step>
      </div>
    </div>
  );
}

const Step = ({ n, title, children }: { n: number; title: string; children: React.ReactNode }) => (
  <section>
    <h3 className="mb-1.5 font-medium">
      <span className="num mr-2 text-ink-3">{n}</span>
      {title}
    </h3>
    {children}
  </section>
);
