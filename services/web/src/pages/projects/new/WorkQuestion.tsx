/** Who labels and how, as a sentence whose parts can be changed, and the people who take part. */
import { Check, ChevronDown, Search, UserPlus } from "lucide-react";
import { type ReactNode, useState } from "react";
import { api } from "@/api/client";
import { cn } from "@/lib/cn";
import { count, plural } from "@/lib/format";
import { Invite } from "@/pages/members/Invite";
import { useCan, useMe, useOrg } from "@/shell/me";
import {
  Avatar,
  Button,
  LoadError,
  Notice,
  OptionList,
  Popover,
  Skeleton,
  search,
  TextButton,
  Waiting,
} from "@/ui";
import { Amount, PersonChoice } from "../parts";
import { type Worker, wordsOf } from "../people";
import { lengthInWords, type Rules, withRules } from "../talk/talks";
import type { Workflow } from "../workflow";

const NUMBERS = ["", "One person", "Two people", "Three people", "Four people", "Five people"];
const persons = (n: number) => NUMBERS[n] ?? `${count(n)} people`;
const LENGTHS = [
  [1, 5],
  [2, 10],
  [5, 10],
  [3, 20],
] as const;
const SHARES: [number, string][] = [
  [0, "Nobody"],
  [10, "10%"],
  [25, "25%"],
  [100, "All"],
];

export function WorkQuestion({
  one,
  workflow,
  onChange,
  everybody,
  chosen,
  onPeople,
  talk,
  onTalk,
}: {
  /** What one of the items is called, such as image. */
  one: string;
  workflow: Workflow;
  onChange: (workflow: Workflow) => void;
  everybody: { people: Worker[]; isPending: boolean; error: unknown };
  /** Their addresses, because those who were only invited have nothing else yet. */
  chosen: string[];
  onPeople: (chosen: string[]) => void;
  /** For conversations, which only one person can hold: how long they are. */
  talk?: Rules;
  onTalk?: (rules: Rules) => void;
}) {
  const { labels_per_item: people, review_percent: share } = workflow;
  const set = (change: Partial<Workflow>) => onChange({ ...workflow, ...change });
  const several = people > 1;
  const labelers = everybody.people.filter(
    (p) => p.can("task.annotate") && (p.everywhere || chosen.includes(p.user.email)),
  ).length;
  return (
    <>
      <p className="max-w-[34ch] font-[560] text-[1.625rem] leading-[1.5] tracking-[-0.018em] max-sm:text-[1.375rem]">
        {talk && onTalk ? (
          <>
            One person holds each {one}, of{" "}
            <Part
              label="Messages"
              value={lengthInWords(talk)}
              note="How often the person writes. From the first number on, they may submit the conversation."
              options={LENGTHS.map(([min_turns, max_turns]) => ({
                name: lengthInWords({ min_turns, max_turns }),
                on: talk.min_turns === min_turns && talk.max_turns === max_turns,
                pick: () => onTalk({ min_turns, max_turns }),
              }))}
              other={
                <span className="flex items-center gap-2">
                  <Amount
                    live
                    aria-label="At least so many messages"
                    className="w-16"
                    min={1}
                    max={100}
                    value={talk.min_turns ?? 1}
                    onChange={(min_turns) => onTalk(withRules(talk, { min_turns }))}
                  />
                  to
                  <Amount
                    live
                    aria-label="At most so many messages"
                    className="w-16"
                    min={1}
                    max={100}
                    value={talk.max_turns ?? 10}
                    onChange={(max_turns) => onTalk(withRules(talk, { max_turns }))}
                  />
                </span>
              }
            />
          </>
        ) : (
          <>
            <Part
              label="People per item"
              value={persons(people)}
              note={`Several people label the same ${one} without seeing each other’s labels. It costs more and shows how reliable they are.`}
              options={[1, 2, 3].map((n) => ({
                name: persons(n),
                on: people === n,
                pick: () => set({ labels_per_item: n }),
              }))}
              other={
                <Amount
                  live
                  aria-label="People per item"
                  min={1}
                  max={25}
                  unit="people"
                  value={people}
                  onChange={(labels_per_item) => set({ labels_per_item })}
                />
              }
            />{" "}
            {several ? "label" : "labels"} each {one}
          </>
        )}
        . {share > 0 && "A reviewer looks at "}
        <Part
          label="Reviewed"
          value={share === 0 ? "Nobody" : share === 100 ? "all of them" : `${share}% of them`}
          note={
            several
              ? "The share a second pair of eyes checks. Items on which people agree less than 50% are always reviewed, also when it is only about one question or about what they marked."
              : "The share a second pair of eyes checks before it is done."
          }
          options={SHARES.map(([n, name]) => ({
            name,
            on: share === n,
            pick: () => set({ review_percent: n }),
          }))}
          other={
            <Amount
              live
              aria-label="Share that is reviewed"
              min={0}
              max={100}
              unit="%"
              value={share}
              onChange={(review_percent) => set({ review_percent })}
            />
          }
        />
        {share === 0 && " looks at them again"}
        {several && share < 100 ? `, ${share ? "and" : "except"} where they differ a lot.` : "."}
      </p>

      <h2 className="mt-10 mb-3 font-[620] text-heading">Who takes part?</h2>
      <People {...everybody} chosen={chosen} onChange={onPeople} labelers={labelers} />
      {!everybody.isPending && labelers < people && (
        <Notice tone="warn" className="mt-5">
          Each {one} needs {people} people, and only {labelers} can label. Add people, or{" "}
          <TextButton onClick={() => set({ labels_per_item: Math.max(1, labelers) })}>
            ask for {Math.max(1, labelers)}
          </TextButton>
          .
        </Notice>
      )}
    </>
  );
}

/** A part of the sentence that opens its choices. */
function Part({
  label,
  value,
  note,
  options,
  other,
}: {
  label: string;
  value: string;
  note: string;
  options: { name: string; on: boolean; pick: () => void }[];
  /** For numbers that are not among the options. */
  other: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      className="w-80"
      trigger={
        <button
          type="button"
          aria-label={`${label}: ${value}`}
          className="-mx-1 inline-flex items-baseline gap-1 whitespace-nowrap rounded-sm bg-accent-soft px-2 text-accent-ink leading-[1.35] transition-colors hover:bg-accent hover:text-on-accent"
        >
          {value}
          <ChevronDown className="size-4 self-center" aria-hidden />
        </button>
      }
    >
      <p className="mb-3 text-ink-2 text-small">{note}</p>
      <ul className="-mx-2 mb-3">
        {options.map((o) => (
          <li key={o.name}>
            <button
              type="button"
              aria-pressed={o.on}
              onClick={() => {
                o.pick();
                setOpen(false);
              }}
              className="flex h-9 w-full items-center justify-between rounded-sm px-2 text-left font-[540] text-body hover:bg-hover pointer-coarse:h-11"
            >
              {o.name}
              {o.on && <Check className="size-4 text-accent" aria-hidden />}
            </button>
          </li>
        ))}
      </ul>
      <div className="flex items-center justify-between gap-3 text-small">
        <span className="font-[560]">Another number</span>
        {other}
      </div>
    </Popover>
  );
}

const SHOWN = 11;
/** Of those who take part. More are only counted. */
const MOST_SHOWN = 30;

/** Everybody who can label or review, to tick. Those with every project take part anyway. */
function People({
  people,
  isPending,
  error,
  chosen,
  onChange,
  labelers,
}: {
  people: Worker[];
  isPending: boolean;
  error: unknown;
  chosen: string[];
  onChange: (chosen: string[]) => void;
  labelers: number;
}) {
  const me = useMe();
  const org = useOrg();
  const canInvite = useCan("members.manage");
  const { data: members } = api.useQuery("get", "/orgs/{org_id}/members", {
    params: { path: { org_id: org.id } },
  });
  const [inviting, setInviting] = useState(false);
  const [query, setQuery] = useState("");
  if (error) return <LoadError error={error} className="py-6" />;
  if (isPending)
    return (
      <Waiting>
        <Skeleton className="h-24 w-full rounded-md" />
      </Waiting>
    );
  const anyway = people.filter((p) => p.everywhere && p.can("task.annotate"));
  const others = people.filter((p) => !p.everywhere && p.can("task.annotate"));
  const toggle = (email: string) =>
    onChange(chosen.includes(email) ? chosen.filter((c) => c !== email) : [...chosen, email]);
  // Of very many, those who were found by their name come first.
  const taking = others.filter((p) => chosen.includes(p.user.email));
  const shown =
    others.length > SHOWN + 1
      ? [...taking, ...others.filter((p) => !chosen.includes(p.user.email))].slice(
          0,
          Math.min(Math.max(SHOWN, taking.length), MOST_SHOWN),
        )
      : others;
  const options = others.map((p) => ({
    value: p.user.email,
    text: wordsOf(p),
    label: <PersonChoice user={p.user} />,
    note: p.team,
  }));
  const found = query.trim() ? search(options, query).map((o) => o.value) : [];
  const hasAll = found.every((email) => chosen.includes(email));
  return (
    <>
      {(others.length > 0 || canInvite) && (
        <div className="flex flex-wrap gap-2">
          {shown.map((p) => {
            const on = chosen.includes(p.user.email);
            return (
              <button
                key={p.user.id}
                type="button"
                aria-pressed={on}
                title={p.user.email}
                onClick={() => toggle(p.user.email)}
                className={cn(
                  "inline-flex h-11 max-w-full items-center gap-2 rounded-full py-1 pr-4 pl-1.5 font-[540] text-body transition-colors",
                  on ? "bg-accent text-on-accent" : "bg-pressed hover:bg-line-2",
                )}
              >
                {on ? (
                  <span className="grid size-8 place-items-center rounded-full bg-on-accent/20">
                    <Check className="size-4" aria-hidden />
                  </span>
                ) : (
                  <Avatar name={p.user.name} size="md" />
                )}
                <span className="truncate">{p.user.name}</span>
                {p.invited && (
                  <span className={cn("text-small", !on && "text-ink-3")}>invited</span>
                )}
                {p.can("task.review") && (
                  <span className={cn("text-small", !on && "text-ink-3")}>reviews too</span>
                )}
              </button>
            );
          })}
          {taking.length > shown.length && (
            <span className="self-center px-2 text-ink-2">
              and {count(taking.length - shown.length)} more
            </span>
          )}
          {shown.length < others.length && (
            <Popover
              onOpenChange={() => setQuery("")}
              className="w-96 p-0"
              trigger={
                <Button variant="ghost" icon={Search} className="h-11 rounded-full">
                  Find one of {count(others.length)}
                </Button>
              }
            >
              <OptionList
                stays
                className="max-h-80"
                placeholder={others.some((p) => p.team) ? "Name, email or team" : "Name or email"}
                chosen={new Set(chosen)}
                onPick={toggle}
                onQuery={setQuery}
                options={options}
              />
              {found.length > 1 && (
                <div className="border-t p-1.5">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="w-full"
                    onClick={() =>
                      onChange(
                        hasAll
                          ? chosen.filter((c) => !found.includes(c))
                          : [...new Set([...chosen, ...found])],
                      )
                    }
                  >
                    {hasAll ? "Take out" : "Add"} all {count(found.length)}
                  </Button>
                </div>
              )}
            </Popover>
          )}
          {canInvite && (
            <Button
              variant="ghost"
              icon={UserPlus}
              className="h-11 rounded-full"
              onClick={() => setInviting(true)}
            >
              Invite people
            </Button>
          )}
        </div>
      )}
      <p className="mt-3 text-body text-ink-2">
        {labelers > 1
          ? `${plural(labelers, "person", "people")} can label. `
          : others.length === 0 && "Nobody else can label yet. "}
        {anyway.some((p) => p.user.id === me.id)
          ? `You${anyway.length > 1 ? ` and ${plural(anyway.length - 1, "other manager")}` : ""} can always label.`
          : anyway.length > 0 && `${plural(anyway.length, "manager")} can always label.`}
      </p>
      {inviting && (
        <Invite
          members={members ?? []}
          onInvited={(emails) => onChange([...new Set([...chosen, ...emails])])}
          onClose={() => setInviting(false)}
        />
      )}
    </>
  );
}
