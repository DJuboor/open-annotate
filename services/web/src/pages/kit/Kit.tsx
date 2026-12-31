/** Every component in its states, to look at while working on them. Only in development. */
import { Copy, Download, Image, Inbox, Pencil, Play, Plus, Settings2, Trash2 } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTheme } from "@/lib/theme";
import {
  Ago,
  Avatar,
  Badge,
  Button,
  ButtonLink,
  Checkbox,
  ClassName,
  Combobox,
  CopyField,
  confirm,
  DataTable,
  Dialog,
  Empty,
  Field,
  FileDrop,
  FilterBar,
  IconButton,
  Input,
  ItemName,
  Kbd,
  Logo,
  Markdown,
  Menu,
  Meter,
  MultiCombobox,
  Notice,
  Page,
  Panel,
  Person,
  Popover,
  RowActions,
  SearchInput,
  Section,
  Segmented,
  Select,
  SelectionBar,
  Setting,
  Sheet,
  Skeleton,
  Spinner,
  StateBar,
  StateLabel,
  Switch,
  Tabs,
  Textarea,
  TextButton,
  Tooltip,
  toast,
  toggled,
} from "@/ui";
import { Charts } from "./Charts";

const CLASSES = [
  { value: "car", text: "Car", color: "#2563EB" },
  { value: "person", text: "Person", color: "#E11D48" },
  { value: "bike", text: "Bicycle", color: "#059669" },
  { value: "light", text: "Traffic light", color: "#D97706" },
];
const ROWS = Array.from({ length: 200 }, (_, i) => ({
  id: String(i),
  name: `front-camera/frame-${String(i * 37).padStart(5, "0")}.jpg`,
  state: (["todo", "review", "done", "skipped"] as const)[i % 4]!,
  labels: (i * 13) % 40,
  at: new Date(Date.now() - i * 5_400_000).toISOString(),
}));

const Row = ({ children }: { children: ReactNode }) => (
  <div className="flex flex-wrap items-center gap-3">{children}</div>
);

export default function Kit() {
  const { theme, setTheme } = useTheme();
  const [text, setText] = useState("");
  const [on, setOn] = useState(true);
  const [one, setOne] = useState<string | null>("car");
  const [many, setMany] = useState<string[]>(["car", "bike"]);
  const [view, setView] = useState<"list" | "grid">("list");
  const [tab, setTab] = useState<"one" | "two">("one");
  const [picked, setPicked] = useState<Set<string>>(new Set(["1"]));
  const [dialog, setDialog] = useState(false);
  const [sheet, setSheet] = useState(false);
  return (
    <div data-scroll className="h-dvh overflow-auto">
      <Page
        title="Component kit"
        description="What every page is made of. Class colors are the only colors, apart from the accent and errors."
        actions={
          <Segmented
            aria-label="Theme"
            value={theme}
            onChange={setTheme}
            options={[
              { value: "light", label: "Light" },
              { value: "dark", label: "Dark" },
              { value: "system", label: "System" },
            ]}
          />
        }
      >
        <Section title="Buttons">
          <Row>
            <Button variant="primary" icon={Plus}>
              New project
            </Button>
            <Button icon={Download}>Export</Button>
            <Button variant="ghost">Cancel</Button>
            <Button variant="danger">Delete</Button>
            <Button loading>Saving</Button>
            <Button disabled>Not now</Button>
            <Button size="sm">Small</Button>
            <Button size="xs">Tiny</Button>
            <ButtonLink to="/kit">A link</ButtonLink>
            <IconButton icon={Settings2} label="Settings" keys="s" />
            <IconButton icon={Pencil} label="Drawing" pressed />
            <TextButton>Show all</TextButton>
            <Logo />
          </Row>
        </Section>
        <Section title="Fields">
          <div className="grid max-w-3xl gap-5 sm:grid-cols-2">
            <Field label="Name" hint="People see this in their list of work">
              <Input
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder="Street scenes"
              />
            </Field>
            <Field label="Address" error="This address is not reachable">
              <Input defaultValue="https://example" />
            </Field>
            <Field label="Class">
              <Combobox
                value={one}
                onChange={setOne}
                options={CLASSES.map((c) => ({
                  ...c,
                  label: <ClassName name={c.text} color={c.color} />,
                }))}
              />
            </Field>
            <Field label="Classes" optional>
              <MultiCombobox value={many} onChange={setMany} options={CLASSES} placeholder="Any" />
            </Field>
            <Field label="Role">
              <Select
                value="annotator"
                onChange={() => {}}
                options={[
                  { value: "annotator", label: "Annotator", description: "Labels tasks" },
                  { value: "reviewer", label: "Reviewer", description: "Labels and reviews" },
                ]}
              />
            </Field>
            <Field label="Instructions">
              <Textarea placeholder="Write in Markdown" />
            </Field>
            <SearchInput value={text} onChange={setText} placeholder="Search tasks" />
            <Row>
              <Checkbox checked={on} onChange={setOn}>
                Blind review
              </Checkbox>
              <Switch checked={on} onChange={setOn} aria-label="On" />
              <Segmented
                aria-label="View"
                value={view}
                onChange={setView}
                options={[
                  { value: "list", label: "List" },
                  { value: "grid", label: "Grid" },
                ]}
              />
            </Row>
          </div>
        </Section>
        <Section title="Marks">
          <Row>
            <Badge>Draft</Badge>
            <Badge tone="accent">New</Badge>
            <Badge tone="good">Published</Badge>
            <Badge tone="warn">Due today</Badge>
            <Badge tone="bad">Failed</Badge>
            {CLASSES.map((c) => (
              <ClassName key={c.value} name={c.text} color={c.color} />
            ))}
            <Kbd keys="mod+enter" />
            <Avatar name="Ada Lovelace" />
            <Person user={{ name: "Grace Hopper", email: "grace@example.com" }} />
            <Ago value={ROWS[3]!.at} />
            <Spinner />
          </Row>
          <div className="mt-4 max-w-xl space-y-3">
            <Row>
              <StateLabel state="todo" />
              <StateLabel state="review" />
              <StateLabel state="done" />
              <StateLabel state="skipped" />
            </Row>
            <StateBar progress={{ total: 1184, review: 130, done: 610, skipped: 24 }} />
            <Meter value={0.72} />
            <Skeleton className="w-64" />
          </div>
        </Section>
        <Section title="Messages">
          <div className="max-w-3xl space-y-3">
            <Notice title="Labels are kept with their version">
              Nothing is overwritten by a new export.
            </Notice>
            <Notice tone="warn" title="A reviewer sent this back">
              The two cars at the left edge are missing.
            </Notice>
            <Notice
              tone="bad"
              title="The export stopped"
              action={<TextButton>Try again</TextButton>}
            >
              The disk is full.
            </Notice>
            <Row>
              <Button
                size="sm"
                onClick={() => toast("Submitted", { label: "Undo", run: () => {} })}
              >
                Toast
              </Button>
              <Button size="sm" onClick={() => toast("Something is missing", undefined, "bad")}>
                Error toast
              </Button>
              <Button
                size="sm"
                onClick={() =>
                  confirm({
                    title: "Delete this dataset?",
                    body: "Its 1,204 items are removed.",
                    action: "Delete",
                    danger: true,
                    typed: "street",
                  })
                }
              >
                Confirm
              </Button>
              <Button size="sm" onClick={() => setDialog(true)}>
                Dialog
              </Button>
              <Button size="sm" onClick={() => setSheet(true)}>
                Sheet
              </Button>
              <Tooltip content="Saves the label" keys="mod+s">
                <Button size="sm">Tooltip</Button>
              </Tooltip>
              <Popover trigger={<Button size="sm">Popover</Button>}>Anything fits in here.</Popover>
              <Menu
                trigger={<Button size="sm">Menu</Button>}
                items={[
                  { label: "Rename", icon: Pencil, onSelect: () => {} },
                  { label: "Duplicate", icon: Copy, keys: "mod+d", onSelect: () => {} },
                  "line",
                  { label: "Delete", icon: Trash2, danger: true, onSelect: () => {} },
                ]}
              />
            </Row>
            <CopyField value="uv run openannotate login" />
            <Panel className="max-w-3xl">
              <Setting title="Review" description="A second person checks every task">
                <Switch checked={on} onChange={setOn} aria-label="Review" />
              </Setting>
              <Setting title="People per task" description="How many label each item independently">
                <Input defaultValue="2" className="w-20" />
              </Setting>
            </Panel>
            <Markdown>
              {
                "## How to label\n\nDraw boxes around **every** car, also those that are *partly* hidden.\n\n- One box per car\n- Use `occluded` when you see less than half"
              }
            </Markdown>
          </div>
        </Section>
        <Section title="Charts">
          <Charts />
        </Section>
        <Section title="Files">
          <FileDrop onFiles={(files) => toast(files.map((f) => f.path).join(", "))}>
            <Empty icon={Inbox} title="No items yet" action={<Button>Choose files</Button>}>
              Drop files or a whole folder here.
            </Empty>
          </FileDrop>
          <ItemName name="harbor-2026-08/images/night/IMG_4100.jpg" className="mt-4 w-48" />
        </Section>
        <Section title="Table">
          <div className="mb-3">
            <FilterBar
              filters={[
                {
                  id: "state",
                  name: "State",
                  value: many.includes("car") ? "To label, In review" : null,
                  onClear: () => setMany([]),
                  choices: {
                    options: [
                      { value: "car", text: "To label" },
                      { value: "bike", text: "In review" },
                    ],
                    chosen: many,
                    many: true,
                    onPick: (value) => setMany(toggled(many, value)),
                  },
                },
                {
                  id: "class",
                  name: "Class",
                  value: many.includes("bike") ? "Bicycle" : null,
                  onClear: () => setMany([]),
                  edit: () => <p className="p-3 text-small">Any form fits in here.</p>,
                },
              ]}
            >
              <SearchInput value={text} onChange={setText} placeholder="Search tasks" />
            </FilterBar>
          </div>
          <Tabs
            value={tab}
            onChange={setTab}
            tabs={[
              { value: "one", label: "Tasks" },
              { value: "two", label: "Nothing here" },
            ]}
          />
          <DataTable
            label="Tasks"
            rows={tab === "one" ? ROWS : []}
            rowKey={(r) => r.id}
            to={() => "/kit"}
            selected={picked}
            onSelect={setPicked}
            empty={
              <Empty
                icon={Inbox}
                title="No tasks yet"
                action={<Button variant="primary">Add data</Button>}
              >
                Tasks appear when the project has a dataset.
              </Empty>
            }
            columns={[
              { id: "name", header: "Item", width: "minmax(0,3fr)", cell: (r) => r.name },
              {
                id: "state",
                header: "State",
                width: "9rem",
                cell: (r) => <StateLabel state={r.state} />,
              },
              {
                id: "labels",
                header: "Labels",
                width: "6rem",
                align: "right",
                cell: (r) => r.labels,
              },
              { id: "at", header: "Changed", width: "8rem", cell: (r) => <Ago value={r.at} /> },
              {
                id: "more",
                header: "",
                width: "3rem",
                cell: () => (
                  <RowActions>
                    <IconButton icon={Play} label="Open" size="xs" />
                  </RowActions>
                ),
              },
            ]}
          />
          <SelectionBar
            selected={picked.size}
            total={48_213}
            onEverything={() => {}}
            onClear={() => setPicked(new Set())}
          >
            <Button size="sm">Assign</Button>
            <Button size="sm">Priority</Button>
          </SelectionBar>
        </Section>
      </Page>
      <Dialog
        open={dialog}
        onOpenChange={setDialog}
        title="Invite people"
        description="They get a link that works for seven days."
        footer={
          <>
            <Button onClick={() => setDialog(false)}>Cancel</Button>
            <Button variant="primary">Create link</Button>
          </>
        }
      >
        <Field label="Email">
          <Input autoFocus placeholder="ada@example.com" />
        </Field>
      </Dialog>
      <Sheet open={sheet} onOpenChange={setSheet} title="Item">
        <Empty icon={Image} title="Nothing selected">
          Pick an item to see its details.
        </Empty>
      </Sheet>
    </div>
  );
}
