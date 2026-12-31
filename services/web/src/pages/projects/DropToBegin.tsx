import type { ReactNode } from "react";
import { useBeginning } from "@/pages/datasets/add/useIntake";
import { useCan } from "@/shell/me";
import { FileDrop, Notice } from "@/ui";

/** A page about projects, where files that are dropped begin a new one. */
export function DropToBegin({ children }: { children: ReactNode }) {
  const { take, problem } = useBeginning();
  return (
    <FileDrop
      page
      disabled={!useCan("project.create")}
      hint="Drop to start a project"
      onFiles={take}
    >
      {problem && (
        <Notice tone="bad" title="Nothing here can be labeled" className="mb-6">
          {problem}
        </Notice>
      )}
      {children}
    </FileDrop>
  );
}
