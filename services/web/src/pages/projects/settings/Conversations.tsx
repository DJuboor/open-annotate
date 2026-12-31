/** Who answers when people talk in this project, how many answer, and how long it goes on. */
import { useState } from "react";
import { useProject } from "@/shell/project";
import { messageOf, Panel, SaveBar, Section, Segmented, Setting, Switch, toast } from "@/ui";
import { Amount } from "../parts";
import { Speakers } from "../talk/Speakers";
import { lacking, type Rules, withRules } from "../talk/talks";
import { workflowOf } from "../workflow";
import { useSaveProject } from "./save";

const MOST = 4;

export default function Conversations() {
  const project = useProject();
  const save = useSaveProject();
  const workflow = workflowOf(project);
  const [changed, setChanged] = useState<Rules | null>(null);
  const rules = changed ?? workflow.talk;
  if (!rules) return null;
  const set = (change: Partial<Rules>) => setChanged(withRules(rules, change));
  const { models = [], answers = 2 } = rules;
  const lacks = lacking(rules);
  const apply = () =>
    save.mutate(
      {
        params: { path: { project_id: project.id } },
        body: { workflow: { ...workflow, talk: rules } },
      },
      {
        onSuccess: () => {
          setChanged(null);
          toast("Saved");
        },
      },
    );
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        // Connecting a model is a form of its own, on top of this one.
        if (e.target === e.currentTarget && !lacks) apply();
      }}
    >
      <h3 className="mb-3 font-[620] text-heading">Who answers</h3>
      <Speakers speakers={models} onChange={(models) => set({ models })} wanted={answers} />
      <p className="mt-4 max-w-[66ch] text-pretty text-ink-3 text-small">
        Conversations that have begun keep their models, as long as those are in this list. What a
        model has answered stays, also when it leaves.
      </p>
      <Section title="How a conversation goes">
        <Panel>
          <Setting
            title="Answers to each message"
            description={
              models.length > answers
                ? `Each conversation draws ${answers} of the ${models.length} models and keeps them to its end.`
                : "With several, people see them side by side and say which is better."
            }
          >
            <Segmented
              aria-label="Answers to each message"
              value={String(answers)}
              onChange={(n) => set({ answers: Number(n) })}
              options={Array.from({ length: MOST }, (_, i) => ({
                value: String(i + 1),
                label: String(i + 1),
              }))}
            />
          </Setting>
          <Setting
            title="Messages of the person"
            description="From the first number on they may end the conversation. At the second it ends."
          >
            <Amount
              live
              aria-label="At least so many messages"
              className="w-16"
              min={1}
              max={100}
              value={rules.min_turns ?? 1}
              onChange={(min_turns) => set({ min_turns })}
            />
            to
            <Amount
              live
              aria-label="At most so many messages"
              className="w-16"
              min={1}
              max={100}
              value={rules.max_turns ?? 10}
              onChange={(max_turns) => set({ max_turns })}
            />
          </Setting>
          <Setting
            title="Better answers"
            description="People may write what a model should have said, and the conversation goes on with it."
          >
            <Switch
              aria-label="Better answers"
              checked={rules.rewrite ?? true}
              onChange={(rewrite) => set({ rewrite })}
            />
          </Setting>
          <Setting
            title="Longest answer"
            description="A model is stopped there, and what it thinks before it answers counts too. 8,192 tokens are about 6,000 English words."
          >
            <Amount
              live
              aria-label="Longest answer, in tokens"
              className="w-24"
              min={16}
              max={100_000}
              value={rules.max_tokens ?? 8192}
              unit="tokens"
              onChange={(max_tokens) => set({ max_tokens })}
            />
          </Setting>
        </Panel>
      </Section>
      <SaveBar
        show={!!changed}
        saving={save.isPending}
        disabled={!!lacks}
        error={save.error && messageOf(save.error)}
        onDiscard={() => setChanged(null)}
      >
        {lacks ?? undefined}
      </SaveBar>
    </form>
  );
}
