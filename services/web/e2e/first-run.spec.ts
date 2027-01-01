import { expect, test } from "@playwright/test";
import type { components } from "../src/api/schema";
import { Api, OWNER, ready, SIGNED_IN } from "./world";

test("somebody who just started the product labels something within a minute", async ({ page }) => {
  test.setTimeout(600_000); // for the last step
  await page.goto("/");
  const next = page.getByRole("button", { name: "Continue" });
  await page.getByLabel("Your name").fill("Ada");
  await next.click();
  await page.getByLabel("Email").fill(OWNER.email);
  await next.click();
  await page.getByLabel("Password", { exact: true }).fill(OWNER.password);
  await next.click();
  await page.getByLabel("Organization").fill("Northlight");
  await page.getByRole("button", { name: "Create account" }).click();

  // The sample projects are added in the background and appear by themselves.
  await page.getByRole("button", { name: /^Add \d+ sample projects$/ }).click();
  await page.getByRole("link", { name: /^Label .* of News/ }).click({ timeout: 60_000 });
  await ready(page);
  const task = new URL(page.url()).pathname;
  await page.getByRole("button", { name: "Submit" }).click();
  await expect(page.getByText("Submitted", { exact: true })).toBeVisible();
  await expect(page).not.toHaveURL(new RegExp(task));

  await page.goto("/setup");
  await expect(page, "nobody can set it up a second time").not.toHaveURL(/setup/);
  await page.context().storageState({ path: SIGNED_IN });

  // The other tests add examples of their own, and the server reads files one after the other.
  const api = new Api(page.request);
  const me = await api.call<components["schemas"]["Me"]>("GET", "/me");
  await api.read(me.organizations[0]!.id);
});
