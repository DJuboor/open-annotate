/** Narrowing down a long list, and doing something with the rows somebody selected. */
import { ChevronLeft, ListFilter, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { count } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, IconButton, TextButton } from "./button";
import { type Option, OptionList } from "./combobox";
import { Popover } from "./overlay";

/** Without choices or a form it was chosen elsewhere, and it can only be taken away here. */
export interface Filter {
  id: string;
  name: string;
  /** Other words that people type to find it, with commas between them. */
  also?: string;
  /** What is chosen, in words, such as "To label, In review". null while it lets everything through. */
  value: ReactNode | null;
  onClear: () => void;
  /** Its values. Typing one into the list of filters finds it there as well. */
  choices?: Choices;
  /** The form that changes it, when that is not a list of values. */
  edit?: (close: () => void) => ReactNode;
}

export interface Choices {
  options: Option[];
  chosen: readonly string[];
  onPick: (value: string) => void;
  /** Several can be chosen one after the other, so the list stays open. */
  many?: boolean;
  placeholder?: string;
  empty?: ReactNode;
  /** Offers what was typed as a value when there is none like it. */
  onCreate?: (text: string) => void;
}

/** The values without this one when it was among them, else with it. */
export const toggled = (values: readonly string[], value: string): string[] =>
  values.includes(value) ? values.filter((v) => v !== value) : [...values, value];

/**
 * The filters of a list in one row: those in use as chips that open to change them, then a button
 * for the others.
 */
export function FilterBar({ filters, children }: { filters: Filter[]; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {children}
      <FilterChips filters={filters}>
        <FilterButton filters={filters} />
      </FilterChips>
    </div>
  );
}

/** The filters in use. The children stand before the button that clears them all. */
export function FilterChips({ filters, children }: { filters: Filter[]; children?: ReactNode }) {
  const used = filters.filter((f) => f.value !== null);
  return (
    <>
      {used.map((f) => (
        <Chip key={f.id} filter={f} />
      ))}
      {children}
      {used.length > 1 && (
        <TextButton onClick={() => used.forEach((f) => void f.onClear())}>Clear all</TextButton>
      )}
    </>
  );
}

/** Opens the list of filters. With icon it is only that, with a dot while some are in use. */
export function FilterButton({ filters, icon = false }: { filters: Filter[]; icon?: boolean }) {
  const [adding, setAdding] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const editing = filters.find((f) => f.id === adding);
  const close = () => {
    setOpen(false);
    setAdding(null);
  };
  const isUsed = filters.some((f) => f.value !== null);
  return (
    <Popover
      open={open}
      onOpenChange={(on) => (on ? setOpen(true) : close())}
      className="w-72 p-0"
      align={icon ? "end" : "start"}
      trigger={
        icon ? (
          <button
            type="button"
            aria-label="Filter"
            className="relative grid size-9.5 shrink-0 place-items-center rounded-[11px] text-ink-2 transition-colors hover:bg-hover hover:text-ink data-[state=open]:bg-pressed pointer-coarse:size-11"
          >
            <ListFilter className="size-4.5" aria-hidden />
            {isUsed && (
              <span className="absolute top-2 right-2 size-2 rounded-full bg-accent" aria-hidden />
            )}
          </button>
        ) : (
          <Button size="sm" icon={ListFilter}>
            Filter
          </Button>
        )
      }
    >
      {editing ? (
        <>
          <button
            type="button"
            onClick={() => setAdding(null)}
            className="flex h-11 w-full items-center gap-1.5 border-b px-3 text-left font-[560] text-small hover:bg-hover"
          >
            <ChevronLeft className="size-4 text-ink-3" aria-hidden />
            {editing.name}
          </button>
          <Form filter={editing} close={close} />
        </>
      ) : (
        <Names filters={filters} onOpen={setAdding} close={close} />
      )}
    </Popover>
  );
}

/** Finds a filter by its name, or a value of one: who types "dog" need not know where dogs are. */
function Names({
  filters,
  onOpen,
  close,
}: {
  filters: Filter[];
  onOpen: (id: string) => void;
  close: () => void;
}) {
  const offered = filters.filter((f) => f.choices || f.edit);
  const values = offered.flatMap(({ id, name, choices }) =>
    (choices?.options ?? []).map((option) => ({
      ...option,
      value: JSON.stringify([id, option.value]),
      note: name,
      isHidden: true,
    })),
  );
  return (
    <OptionList
      className="max-h-96"
      placeholder="Filter by"
      options={[
        ...offered.map((f) => ({ value: JSON.stringify([f.id]), text: f.name, also: f.also })),
        ...values,
      ]}
      onPick={(picked) => {
        const [id, value]: [string, string?] = JSON.parse(picked);
        if (value === undefined) return onOpen(id);
        offered.find((f) => f.id === id)!.choices!.onPick(value);
        close();
      }}
    />
  );
}

function Form({ filter, close }: { filter: Filter; close: () => void }) {
  if (!filter.choices) return filter.edit?.(close);
  const { chosen, onPick, many, ...list } = filter.choices;
  return (
    <OptionList
      className="max-h-80"
      {...list}
      stays={many}
      chosen={new Set(chosen)}
      onPick={(value) => {
        onPick(value);
        if (!many) close();
      }}
    />
  );
}

function Chip({ filter }: { filter: Filter }) {
  const [open, setOpen] = useState(false);
  const name = (
    <>
      <span className="shrink-0 opacity-75">{filter.name}</span>
      <span className="truncate font-[580]">{filter.value}</span>
    </>
  );
  return (
    <span className="inline-flex h-8.5 max-w-80 items-center rounded-sm bg-accent-soft text-accent-ink text-small pointer-coarse:h-10">
      {filter.choices || filter.edit ? (
        <Popover
          open={open}
          onOpenChange={setOpen}
          className="w-72 p-0"
          trigger={
            <button
              type="button"
              className="flex h-full min-w-0 items-center gap-1.5 rounded-l-sm pr-1 pl-3 hover:bg-hover"
            >
              {name}
            </button>
          }
        >
          <Form filter={filter} close={() => setOpen(false)} />
        </Popover>
      ) : (
        <span className="flex min-w-0 items-center gap-1.5 pr-1 pl-3">{name}</span>
      )}
      <button
        type="button"
        aria-label={`Remove the filter ${filter.name}`}
        onClick={filter.onClear}
        className="grid h-full w-8 shrink-0 place-items-center rounded-r-sm opacity-75 hover:bg-hover hover:opacity-100 pointer-coarse:w-10"
      >
        <X className="size-3.5" aria-hidden />
      </button>
    </span>
  );
}

/**
 * What can be done with the selected rows. It floats above the end of the list, so it is the
 * last child of the page. On a phone the actions take as many lines as they need.
 */
export function SelectionBar({
  selected,
  total,
  everything,
  onEverything,
  onClear,
  children,
}: {
  /** How many rows are selected. The bar is hidden while it is 0. */
  selected: number;
  /** How many rows match the filters, loaded or not. */
  total?: number;
  /** All of those are selected, also the ones that are not loaded. */
  everything?: boolean;
  onEverything?: () => void;
  onClear: () => void;
  children: ReactNode;
}) {
  const isOpen = selected > 0 || !!everything;
  useShortcuts(
    [{ keys: "escape", label: "Clear the selection", group: "List", run: onClear }],
    isOpen,
  );
  if (!isOpen) return null;
  const canTakeAll = !everything && onEverything && total !== undefined && total > selected;
  return (
    <div className="pointer-events-none sticky bottom-5 z-20 mt-4 flex justify-center max-md:bottom-2">
      <div
        role="toolbar"
        aria-label="Selected rows"
        data-selection
        className="md:scroll-x pointer-events-auto flex max-w-full animate-rise items-center gap-1.5 rounded-md bg-raised py-2 pr-2 pl-4.5 shadow-dialog max-md:w-full max-md:flex-wrap max-md:pl-2 [&>*]:shrink-0"
      >
        <span className="num font-[600] text-small max-md:flex-1 max-md:pl-2">
          {everything && total !== undefined
            ? `All ${count(total)} selected`
            : `${count(selected)} selected`}
        </span>
        {canTakeAll && <TextButton onClick={onEverything}>Select all {count(total)}</TextButton>}
        <span className="mx-1 h-5 w-px bg-line-2 max-md:hidden" />
        <div className="flex items-center gap-1.5 max-md:order-last max-md:basis-full max-md:flex-wrap [&>*]:shrink-0 max-md:[&>*]:flex-auto">
          {children}
        </div>
        <IconButton
          icon={X}
          label="Clear the selection"
          keys="escape"
          size="sm"
          onClick={onClear}
        />
      </div>
    </div>
  );
}
