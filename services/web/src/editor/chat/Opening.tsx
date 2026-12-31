/** What a conversation is about, as long as nobody has said anything. */
import type { ReactNode } from "react";

export const Opening = ({ title, children }: { title: string; children: ReactNode }) => (
  <div className="mx-auto w-full max-w-[47rem] px-5 text-center">
    <h2 className="text-balance font-[620] text-[clamp(1.375rem,3vw,1.875rem)] leading-tight">
      {title}
    </h2>
    <p className="mx-auto mt-3 max-w-[34rem] text-pretty text-body text-ink-2">{children}</p>
  </div>
);
