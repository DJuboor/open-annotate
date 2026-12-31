/** In a Space of Hugging Face, where the app is shown in a frame of huggingface.co. */
import { expect, type Page, test } from "@playwright/test";
import { SPACE_URL, WORK_URL } from "../playwright.config";

test.skip(({ browserName }) => browserName === "webkit", "Safari wants HTTPS, also on localhost");

// Chromium asks before a public site shows one of this computer. A real Space is a public site.
test.use({
  launchOptions: async ({ browserName }, use) => {
    const args = ["--disable-features=LocalNetworkAccessChecks"];
    await use(browserName === "chromium" ? { args } : {});
  },
});

/** Stand in for the page of a Space. Nothing here asks the real one. */
async function openInFrame(page: Page, app: string) {
  const body = `<body style="margin:0"><iframe src="${app}" style="border:0;width:100vw;height:100vh">`;
  await page.route("https://huggingface.co/**", (route) =>
    route.fulfill({ contentType: "text/html", body }),
  );
  await page.goto("https://huggingface.co/spaces/grace/labels");
  return page.frameLocator("iframe");
}

test("the maker of a Space signs in from its page, and then with a password in the frame", async ({
  page,
  request,
  browser,
}) => {
  const frame = await openInFrame(page, SPACE_URL);
  const opened = page.context().waitForEvent("page");
  await frame.getByRole("link", { name: "Sign in with Hugging Face" }).click();
  const tab = await opened;
  await expect(tab.getByRole("heading", { name: "grace" })).toBeVisible();
  await expect(tab.getByText("Everything here is deleted when this Space restarts")).toBeVisible();
  await expect(tab.getByRole("link", { name: "Settings of the Space" })).toHaveAttribute(
    "href",
    "https://huggingface.co/spaces/grace/labels/settings",
  );

  // Somebody without an account at Hugging Face has a password, which works in the frame itself.
  const headers = { Origin: SPACE_URL };
  const { organizations } = await (await tab.request.get(`${SPACE_URL}/api/v1/me`)).json();
  const invited = await tab.request.post(
    `${SPACE_URL}/api/v1/orgs/${organizations[0].id}/invitations`,
    { headers, data: { emails: ["ada@example.com"], role: "annotator" } },
  );
  const [{ link }] = await invited.json();
  const token = link.split("/").pop();
  const accepted = await request.post(`${SPACE_URL}/api/v1/invitations/${token}/accept`, {
    headers,
    data: { name: "Ada", password: "correct horse battery" },
  });
  expect(accepted.ok()).toBe(true);
  const adas = await browser.newContext();
  const hers = await openInFrame(await adas.newPage(), SPACE_URL);
  await hers.getByRole("button", { name: "Use a password" }).click();
  await hers.getByLabel("Email").fill("ada@example.com");
  await hers.getByRole("button", { name: "Continue" }).click();
  await hers.getByLabel("Password").fill("correct horse battery");
  await hers.getByRole("button", { name: "Sign in" }).click();
  await expect(hers.getByRole("heading", { name: "Your work" })).toBeVisible();
  await adas.close();
});

test("an ordinary installation refuses to be shown in a frame", async ({ page }) => {
  const refused = page.waitForEvent("console", (m) => m.text().includes("frame"));
  await openInFrame(page, WORK_URL.replace("0.0.0.0", "localhost"));
  expect((await refused).text()).toMatch(/frame-ancestors|X-Frame-Options/i);
});
