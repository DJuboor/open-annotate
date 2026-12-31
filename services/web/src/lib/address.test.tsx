import { act, renderHook } from "@testing-library/react";
import { createBrowserRouter, RouterProvider } from "react-router";
import { beforeEach, expect, it, vi } from "vitest";
import { useAddress } from "./address";

let address!: ReturnType<typeof useAddress>;
const Page = () => {
  address = useAddress();
  return null;
};
const search = (now: string) => vi.waitFor(() => expect(window.location.search).toBe(now));

beforeEach(() => {
  window.history.pushState(null, "", "/before");
  window.history.pushState(null, "", "/people?q=ada");
  const router = createBrowserRouter([{ path: "*", element: <Page /> }]);
  renderHook(() => null, { wrapper: () => <RouterProvider router={router} /> });
});

it("closes a panel with Back, however many things were open in it", async () => {
  act(() => address.openPanel({ person: "1", part: null }));
  act(() => address.openPanel({ person: "2", part: null }));
  act(() => address.set({ part: "time" }));
  expect(window.location.search).toBe("?q=ada&person=2&part=time");
  act(() => window.history.back());
  await search("?q=ada");
});

it("leaves the page with the first Back after a panel was closed", async () => {
  act(() => address.openPanel({ person: "1" }));
  act(() => address.set({ person: "2" }));
  act(() => address.closePanel({ person: null }));
  await search("?q=ada");
  act(() => window.history.back());
  await vi.waitFor(() => expect(window.location.pathname).toBe("/before"));
});

it("adds up changes that are made before the page is drawn again", async () => {
  await act(async () => {
    address.set({ answer: ["dog", "cat"], kind: "image" });
    address.set({ kind: null });
    address.set({ answer: (now) => now.filter((one) => one !== "dog") });
  });
  await search("?q=ada&answer=cat");
  expect(address.many("answer")).toEqual(["cat"]);
});

it("keeps what else changed while a panel was open", async () => {
  act(() => address.openPanel({ person: "1" }));
  act(() => address.set({ q: "bo" }));
  act(() => address.closePanel({ person: null }));
  await search("?q=bo");
});
