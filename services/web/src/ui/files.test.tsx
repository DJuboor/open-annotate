import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { FileDrop, ItemName, keepMissedFilesOut } from "./files";

const holds = (...names: string[]) => ({
  types: ["Files"],
  items: names.map((name) => ({
    webkitGetAsEntry: () => ({
      name,
      fullPath: `/${name}`,
      isFile: true,
      file: (done: (file: File) => void) => done(new File(["x"], name)),
    }),
  })),
});

test("a page takes files anywhere in the window, and files that nothing takes do not open", async () => {
  keepMissedFilesOut();
  const take = vi.fn();
  const { rerender } = render(
    <FileDrop page hint="Drop to begin" onFiles={take}>
      <p>Projects</p>
    </FileDrop>,
  );
  fireEvent.dragEnter(document.body, { dataTransfer: holds("b.jpg", "a.jpg") });
  expect(screen.queryByText("Drop to begin")).not.toBeNull();
  await act(
    async () => void fireEvent.drop(document.body, { dataTransfer: holds("b.jpg", "a.jpg") }),
  );
  expect(take.mock.calls[0]![0].map((f: { path: string }) => f.path)).toEqual(["a.jpg", "b.jpg"]);
  expect(screen.queryByText("Drop to begin")).toBeNull();
  rerender(<p>A page that takes none</p>);
  expect(fireEvent.drop(document.body, { dataTransfer: holds("a.jpg") })).toBe(false);
  expect(take).toHaveBeenCalledTimes(1);
});

test("where a name is cut, the folders go and the file stays", () => {
  // Given a file in two folders, only the folders are in the part that gives way.
  const { container } = render(<ItemName name="site-a/images/IMG_4100.jpg" />);
  const name = container.firstElementChild!;
  expect(name.textContent).toBe("site-a/images/IMG_4100.jpg");
  expect(name.getAttribute("title")).toBe("site-a/images/IMG_4100.jpg");
  expect(name.lastElementChild!.textContent).toBe("/IMG_4100.jpg");
  expect(name.lastElementChild!.className).toContain("shrink-0");
});
