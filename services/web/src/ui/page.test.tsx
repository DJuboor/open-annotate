import { act, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { expect, it } from "vitest";
import { Page } from "./page";

/** Given another page, the focus is on its title, unless a field on it took the caret. */
it("moves the focus to the title of the page that opens", async () => {
  const router = createMemoryRouter([
    { path: "/", element: <Page title="Projects">{null}</Page> },
    { path: "/members", element: <Page title="Members">{null}</Page> },
    {
      path: "/search",
      element: (
        <Page title="Search">
          {/* biome-ignore lint/a11y/noAutofocus: that is what this is about */}
          <input autoFocus />
        </Page>
      ),
    },
  ]);
  render(<RouterProvider router={router} />);
  expect(document.activeElement).toBe(document.body); // the browser says what it loaded
  await act(() => router.navigate("/members"));
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Members" }));
  await act(() => router.navigate("/search"));
  expect(document.activeElement).toBe(screen.getByRole("textbox"));
});
