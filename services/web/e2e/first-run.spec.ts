import { expect, test } from "@playwright/test";
import { OWNER, ready, SIGNED_IN } from "./world";

test("somebody who just started the product labels something within a minute", async ({ page }) => {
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
});
