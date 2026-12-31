import { QueryObserver } from "@tanstack/react-query";
import { expect, test, vi } from "vitest";
import { queries, refresh } from "./client";

test("what changes before the first answer is there is asked for again", async () => {
  // Given a page that asks for a number, and a change of it before the answer.
  const answers: ((count: number) => void)[] = [];
  const queryFn = () => new Promise<number>((done) => answers.push(done));
  const page = new QueryObserver(queries, { queryKey: ["get", "/me/work"], queryFn });
  const leave = page.subscribe(() => undefined);
  const refreshed = refresh("/me/work");
  answers[0]!(0);
  await vi.waitFor(() => expect(answers).toHaveLength(2));
  answers[1]!(5);
  await refreshed;
  expect(page.getCurrentResult().data).toBe(5);
  leave();
});
