/** Which question comes after the email address, and after the password. */
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queries } from "@/api/client";
import { TooltipProvider } from "@/ui";
import { SignInForm } from "./SignInForm";

beforeEach(() => {
  queries.clear();
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
});
afterEach(() => void vi.unstubAllGlobals());

const show = (onDone = () => {}) =>
  render(
    <QueryClientProvider client={queries}>
      <MemoryRouter>
        <TooltipProvider>
          <SignInForm next="/" onDone={onDone} />
        </TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
const enter = (email: string) => {
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: email } });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
};

/** Given somebody without their phone, a recovery code fits where the six digits go. */
it("takes a recovery code in the field for the six digits", async () => {
  let sent: unknown;
  vi.stubGlobal("fetch", async (request: Request) => {
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/auth/status")) return Response.json({ sso: false });
    if (pathname.endsWith("/auth/login")) return Response.json({ mfa_required: true });
    sent = await request.json();
    return new Response(null, { status: 204 });
  });
  const onDone = vi.fn();
  show(onDone);
  enter("ada@example.com");
  fireEvent.change(await screen.findByLabelText("Password"), { target: { value: "horse" } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  const field = await screen.findByLabelText("Code from your authenticator app");
  fireEvent.change(field, { target: { value: "za7f-viqn-qus4-e63z" } });
  expect(screen.getByLabelText<HTMLInputElement>("Recovery code").value).toBe(
    "za7f-viqn-qus4-e63z",
  );
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  await vi.waitFor(() => expect(onDone).toHaveBeenCalled());
  expect(sent).toEqual({ code: "za7f-viqn-qus4-e63z" });
});

it("offers the provider of a domain before the password, and only the password to others", async () => {
  vi.stubGlobal("fetch", async (request: Request) => {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname.endsWith("/auth/status")) return Response.json({ sso: true });
    if (searchParams.get("email") === "ada@acme.com") return Response.json({ url: "/start" });
    return Response.json({ code: "no_sso", message: "No provider" }, { status: 404 });
  });
  show();
  await screen.findByRole("button", { name: "Use single sign-on" }); // now it is known to exist

  enter("ada@acme.com");
  await screen.findByRole("heading", { name: "How do you sign in?" });
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Use single sign-on" }));
  expect(screen.getByLabelText("Password").closest("[aria-hidden=true]")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  enter("ada@example.com");
  await screen.findByRole("heading", { name: "Enter your password" });
  expect(document.activeElement).toBe(screen.getByLabelText("Password"));
});
