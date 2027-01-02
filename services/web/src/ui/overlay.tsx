import { Check, ChevronRight, type LucideIcon, X } from "lucide-react";
import {
  ContextMenu as RadixContext,
  Dialog as RadixDialog,
  DropdownMenu as RadixMenu,
  Popover as RadixPopover,
  Tooltip as RadixTooltip,
} from "radix-ui";
import { type KeyboardEvent, type ReactElement, type ReactNode, useRef, useState } from "react";
import { create } from "zustand";
import { cn } from "@/lib/cn";
import { backToWork, matches } from "@/lib/shortcuts";
import { Button, IconButton } from "./button";
import { Checkbox, Field, Input } from "./field";
import { Kbd } from "./marks";

type Side = "top" | "right" | "bottom" | "left";

/** A few words about the thing under the pointer or with focus, and its shortcut. */
export function Tooltip({
  content,
  keys,
  side = "bottom",
  children,
}: {
  content: ReactNode;
  keys?: string;
  side?: Side;
  children: ReactElement;
}) {
  if (!content) return children;
  return (
    <RadixTooltip.Root>
      <RadixTooltip.Trigger asChild>{children}</RadixTooltip.Trigger>
      <RadixTooltip.Portal>
        <RadixTooltip.Content
          side={side}
          sideOffset={6}
          collisionPadding={8}
          className="z-80 flex max-w-72 animate-fade items-center gap-2 rounded-[9px] bg-ink px-2.5 py-1.5 font-[520] text-canvas text-caption pointer-coarse:hidden"
        >
          {content}
          {keys && <Kbd keys={keys} inverted />}
        </RadixTooltip.Content>
      </RadixTooltip.Portal>
    </RadixTooltip.Root>
  );
}

/** A small panel next to a button, for filters and short forms. */
export function Popover({
  trigger,
  children,
  align = "start",
  side = "bottom",
  className,
  open,
  onOpenChange,
}: {
  trigger: ReactElement;
  children: ReactNode;
  align?: "start" | "center" | "end";
  side?: Side;
  className?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const opener = useRef<HTMLButtonElement>(null);
  return (
    <RadixPopover.Root open={open} onOpenChange={onOpenChange}>
      <RadixPopover.Trigger ref={opener} asChild>
        {trigger}
      </RadixPopover.Trigger>
      <RadixPopover.Portal>
        <RadixPopover.Content
          onCloseAutoFocus={(e) => backToWork(e, opener.current)}
          align={align}
          side={side}
          sideOffset={6}
          collisionPadding={8}
          className={cn(
            "z-70 max-h-(--radix-popover-content-available-height) max-w-[calc(100vw-1rem)] animate-pop overflow-auto rounded-md bg-raised p-4 shadow-pop outline-none",
            className,
          )}
        >
          {children}
        </RadixPopover.Content>
      </RadixPopover.Portal>
    </RadixPopover.Root>
  );
}

// --- Menus -----------------------------------------------------------------------------------

export interface MenuAction {
  label: ReactNode;
  icon?: LucideIcon;
  keys?: string;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
  onSelect?: () => void;
  items?: MenuEntry[];
}
/** An action, a line between groups, or a heading. */
export type MenuEntry = MenuAction | "line" | { heading: string } | null | false | undefined;

const MENU =
  "z-70 max-h-[min(34rem,100dvh-4rem)] min-w-52 max-w-[calc(100vw-1rem)] animate-pop overflow-y-auto rounded-md bg-raised p-1.5 shadow-pop";
const MENU_ITEM = cn(
  "flex h-9 cursor-pointer select-none items-center gap-2.5 rounded-sm px-2.5 text-small outline-none pointer-coarse:h-11",
  "data-[disabled]:pointer-events-none data-[highlighted]:bg-hover data-[disabled]:text-ink-4 data-[state=open]:bg-hover",
);

type Parts = typeof RadixMenu | typeof RadixContext;

/** The keys that a menu shows choose what they stand beside. */
function chooseByKey(event: KeyboardEvent<HTMLElement>): void {
  if (event.defaultPrevented) return;
  for (const item of event.currentTarget.querySelectorAll<HTMLElement>("[data-keys]")) {
    if (item.hasAttribute("data-disabled") || !matches(event.nativeEvent, item.dataset.keys!))
      continue;
    event.preventDefault();
    item.click();
    return;
  }
}

function MenuItems({ items, parts: M }: { items: MenuEntry[]; parts: Parts }) {
  const hasIcons = items.some(
    (i) => i && typeof i === "object" && "label" in i && (i.icon || i.checked != null),
  );
  return items.map((item, i) => {
    if (!item) return null;
    if (item === "line") {
      const before = items.slice(0, i).findLast(Boolean);
      if (!before || before === "line") return null; // nothing to divide
      return <M.Separator key={i} className="mx-2.5 my-1.5 h-px bg-line" />;
    }
    if ("heading" in item) {
      return (
        <M.Label key={i} className="px-2.5 pt-2 pb-1 text-caption text-ink-3">
          {item.heading}
        </M.Label>
      );
    }
    const Icon = item.checked ? Check : item.icon;
    const content = (
      <>
        {hasIcons && (
          <span className="grid size-4 shrink-0 place-items-center">
            {Icon && (
              <Icon className={cn("size-4", item.checked && "text-accent-ink")} aria-hidden />
            )}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
        {item.keys && <Kbd keys={item.keys} className="pointer-coarse:hidden" />}
      </>
    );
    if (item.items) {
      return (
        <M.Sub key={i}>
          <M.SubTrigger disabled={item.disabled} className={MENU_ITEM}>
            {content}
            <ChevronRight className="size-3.5 text-ink-3" aria-hidden />
          </M.SubTrigger>
          <M.Portal>
            <M.SubContent
              sideOffset={2}
              onKeyDown={chooseByKey}
              className={cn(MENU, "max-h-80 overflow-auto")}
            >
              <MenuItems items={item.items} parts={M} />
            </M.SubContent>
          </M.Portal>
        </M.Sub>
      );
    }
    const props = {
      "data-keys": item.keys,
      disabled: item.disabled,
      onSelect: item.onSelect,
      className: cn(MENU_ITEM, item.danger && "text-bad data-[highlighted]:bg-bad-soft"),
      children: content,
    };
    if (item.checked == null) return <M.Item key={i} {...props} />;
    return <M.CheckboxItem key={i} checked={item.checked} {...props} />;
  });
}

/** Actions behind a button. */
export function Menu({
  trigger,
  items,
  align = "end",
  side = "bottom",
}: {
  trigger: ReactElement;
  items: MenuEntry[];
  align?: "start" | "center" | "end";
  side?: Side;
}) {
  const opener = useRef<HTMLButtonElement>(null);
  return (
    <RadixMenu.Root modal={false}>
      <RadixMenu.Trigger ref={opener} asChild>
        {trigger}
      </RadixMenu.Trigger>
      <RadixMenu.Portal>
        <RadixMenu.Content
          onKeyDown={chooseByKey}
          onCloseAutoFocus={(e) => backToWork(e, opener.current)}
          align={align}
          side={side}
          sideOffset={6}
          collisionPadding={8}
          className={cn(
            MENU,
            "max-h-[min(34rem,var(--radix-dropdown-menu-content-available-height))]",
          )}
        >
          <MenuItems items={items} parts={RadixMenu} />
        </RadixMenu.Content>
      </RadixMenu.Portal>
    </RadixMenu.Root>
  );
}

/** The same actions on a right click. */
export function ContextMenu({
  children,
  items,
  disabled,
}: {
  children: ReactElement;
  items: MenuEntry[];
  /** Neither a right click nor a finger that rests opens it. */
  disabled?: boolean;
}) {
  return (
    <RadixContext.Root modal={false}>
      <RadixContext.Trigger asChild disabled={disabled}>
        {children}
      </RadixContext.Trigger>
      <RadixContext.Portal>
        <RadixContext.Content collisionPadding={8} onKeyDown={chooseByKey} className={MENU}>
          <MenuItems items={items} parts={RadixContext} />
        </RadixContext.Content>
      </RadixContext.Portal>
    </RadixContext.Root>
  );
}

// --- Dialogs ---------------------------------------------------------------------------------

/**
 * Puts the focus on what scrolls in the panel, unless a field in it asked for it, so that the
 * arrow keys and Page Down work. The first button would be "Close", and its tooltip would swallow
 * the first press of Escape.
 */
function focusPanel(event: Event): void {
  event.preventDefault();
  const panel = event.currentTarget as HTMLElement;
  (panel.querySelector<HTMLElement>("[data-panel-body]") ?? panel).focus();
}

const DIALOG_WIDTHS = { sm: "max-w-md", md: "max-w-xl", lg: "max-w-3xl", xl: "max-w-5xl" };

/** On a phone a dialog comes up from the lower edge, where the thumb is. */
const FROM_BELOW = cn(
  "max-sm:inset-x-0 max-sm:top-auto max-sm:bottom-0 max-sm:max-h-[92dvh] max-sm:w-full max-sm:max-w-none max-sm:translate-x-0",
  "max-sm:animate-up max-sm:rounded-b-none max-sm:rounded-t-xl max-sm:pb-safe",
);

/** The mark at the top of what came from below. */
const Grip = () => (
  <span
    aria-hidden
    className="-translate-x-1/2 absolute top-2 left-1/2 h-1 w-9 rounded-full bg-line-2 sm:hidden"
  />
);

/** Interrupts for something that needs an answer. Prefer a page or a sheet for longer work. */
export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  size = "sm",
  stays,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  size?: keyof typeof DIALOG_WIDTHS;
  /** What it shows is gone afterwards, so only a button in it closes it. */
  stays?: boolean;
  /** Makes the dialog a form, so Enter submits it. */
  onSubmit?: () => void;
}) {
  const body = (
    <>
      <div className="flex items-start gap-3 px-5 pt-5 pb-3 sm:px-6 sm:pt-5.5">
        <div className="min-w-0 flex-1">
          <RadixDialog.Title className="font-[640] text-[1.25rem] leading-7 tracking-[-0.016em]">
            {title}
          </RadixDialog.Title>
          {description && (
            <RadixDialog.Description className="mt-1.5 text-body text-ink-2">
              {description}
            </RadixDialog.Description>
          )}
        </div>
        {!stays && (
          <RadixDialog.Close asChild>
            <IconButton icon={X} label="Close" size="sm" className="-mt-0.5 -mr-2" />
          </RadixDialog.Close>
        )}
      </div>
      {children && (
        <div
          data-panel-body
          tabIndex={-1}
          className="min-h-0 flex-1 overflow-auto px-5 py-2 outline-none sm:px-6"
        >
          {children}
        </div>
      )}
      {footer && (
        <footer className="flex justify-end gap-2 px-5 pt-4 pb-5 max-sm:[&>button]:flex-1 sm:px-6 sm:pb-6">
          {footer}
        </footer>
      )}
    </>
  );
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="fixed inset-0 z-40 animate-fade bg-[oklch(0.14_0.02_212/0.42)] dark:bg-[oklch(0.08_0.015_212/0.7)]" />
        <RadixDialog.Content
          aria-describedby={description ? undefined : ""}
          onOpenAutoFocus={focusPanel}
          onEscapeKeyDown={(e) => stays && e.preventDefault()}
          onInteractOutside={(e) => stays && e.preventDefault()}
          className={cn(
            "-translate-x-1/2 fixed top-[max(4vh,min(16vh,50%-20rem))] left-1/2 z-50 flex max-h-[calc(96%-max(4vh,min(16vh,50%-20rem)))] w-[calc(100vw-2rem)] animate-rise rounded-lg bg-raised shadow-dialog outline-none",
            DIALOG_WIDTHS[size],
            FROM_BELOW,
          )}
        >
          <Grip />
          {onSubmit ? (
            <form
              className="flex min-h-0 min-w-0 flex-1 flex-col"
              onSubmit={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onSubmit();
              }}
            >
              {body}
            </form>
          ) : (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">{body}</div>
          )}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}

/** A panel at the right, for details of something in a list that stays visible. */
export function Sheet({
  open,
  onOpenChange,
  title,
  actions,
  footer,
  children,
  className,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  actions?: ReactNode;
  /** Stays in view at the lower edge, for the one thing to do next. */
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  // Taken while rendering, because a field in the sheet may have the focus right after.
  const before = useRef<Element | null>(null);
  const wasOpen = useRef(false);
  if (open && !wasOpen.current) before.current = document.activeElement;
  wasOpen.current = open;
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange} modal={false}>
      <RadixDialog.Portal>
        <RadixDialog.Content
          aria-describedby={undefined}
          data-sheet=""
          onInteractOutside={(e) => e.preventDefault()}
          onOpenAutoFocus={focusPanel}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            if (document.activeElement === document.body) {
              (before.current as HTMLElement | null)?.focus({ preventScroll: true });
            }
          }}
          className={cn(
            "fixed inset-y-2.5 right-2.5 z-30 flex w-[min(30rem,calc(100vw-1.25rem))] animate-slide flex-col overflow-hidden rounded-lg bg-raised shadow-dialog outline-none",
            "max-sm:h-[88dvh]",
            className,
            FROM_BELOW,
          )}
        >
          <Grip />
          <div className="flex h-15 shrink-0 items-center gap-1.5 pt-1 pr-3 pl-5">
            <RadixDialog.Title className="min-w-0 flex-1 truncate font-[620] text-heading">
              {title}
            </RadixDialog.Title>
            {actions}
            <RadixDialog.Close asChild>
              <IconButton icon={X} label="Close" keys="escape" />
            </RadixDialog.Close>
          </div>
          <div
            data-panel-body
            tabIndex={-1}
            className="min-h-0 flex-1 overflow-auto px-5 pt-1 pb-6 outline-none"
          >
            {children}
          </div>
          {footer && <footer className="shrink-0 px-5 pt-3 pb-5">{footer}</footer>}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}

// --- Asking before something that cannot be undone ------------------------------------------

interface Question {
  title: string;
  body?: ReactNode;
  /** The verb on the button, such as "Delete dataset". */
  action: string;
  danger?: boolean;
  /** What people have to type to confirm: the name of what they are about to delete. */
  typed?: string;
  /** Something else to do with it, which is done unless somebody takes the tick away. */
  also?: { label: string; choose: (ticked: boolean) => void };
  /** A field below the question, which tells whoever asks what was chosen in it. */
  field?: ReactNode;
}
const useConfirm = create<{ asked: Question | null; answer: (yes: boolean) => void }>()(() => ({
  asked: null,
  answer: () => {},
}));

/** Asks and waits: `if (await confirm({ title: "Delete 3 items?", action: "Delete" })) …` */
export function confirm(asked: Question): Promise<boolean> {
  return new Promise((resolve) => {
    const answer = (yes: boolean) => {
      useConfirm.setState({ asked: null });
      resolve(yes);
    };
    useConfirm.setState({ asked, answer });
  });
}

export function ConfirmHost() {
  const { asked, answer } = useConfirm();
  const [typed, setTyped] = useState("");
  const [also, setAlso] = useState(true);
  const ready = !asked?.typed || typed.trim() === asked.typed;
  const finish = (yes: boolean) => {
    if (yes) asked?.also?.choose(also);
    setTyped("");
    setAlso(true);
    answer(yes);
  };
  return (
    <Dialog
      open={asked !== null}
      onOpenChange={(open) => !open && finish(false)}
      title={asked?.title}
      description={asked?.body}
      onSubmit={() => ready && finish(true)}
      footer={
        <>
          <Button onClick={() => finish(false)}>Cancel</Button>
          <Button type="submit" variant={asked?.danger ? "danger" : "primary"} disabled={!ready}>
            {asked?.action}
          </Button>
        </>
      }
    >
      {asked?.field}
      {asked?.also && (
        <Checkbox checked={also} onChange={setAlso}>
          {asked.also.label}
        </Checkbox>
      )}
      {asked?.typed && (
        <Field
          label={
            <>
              Type <strong className="select-all font-[680]">{asked.typed}</strong> to confirm
            </>
          }
        >
          <Input autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} />
        </Field>
      )}
    </Dialog>
  );
}

export const TooltipProvider = RadixTooltip.Provider;
