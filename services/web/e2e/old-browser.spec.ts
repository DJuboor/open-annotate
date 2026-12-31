/** People whose browser was not updated for years. */
import { expect, test } from "@playwright/test";

test("a browser that is too old is told so, and which ones work", async ({ page }) => {
  await page.addInitScript(() => Reflect.deleteProperty(URL, "canParse"));
  await page.goto("/");
  await expect(page.getByText("This browser is too old for OpenAnnotate.")).toBeVisible();
  await expect(page.getByRole("textbox")).toHaveCount(0);
});
