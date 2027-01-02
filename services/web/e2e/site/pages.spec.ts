import { expect, type Page, type Request, test } from "@playwright/test";

const ID = /[0-9a-f]{8}-[0-9a-f-]{27}/g;
const LONGEST = process.env.CI ? 60_000 : 20_000; // ms for one page

/** What an address shows. Every project and dataset has pages of its own, and of the rest one is enough. */
const kindOf = (address: string): string => {
  const { pathname, search, searchParams } = new URL(address, "http://demo");
  const names = [...new Set(searchParams.keys())].sort();
  const isEach = /^\/(projects|datasets)\//.test(pathname) && !search;
  return `${isEach ? pathname : pathname.replace(ID, "…")}?${names.join("&")}`;
};

/** Goes to a page of the app. True when it soon had everything that it asked for. */
async function opens(page: Page, address: string, running: Set<Request>): Promise<boolean> {
  await page.evaluate((to) => {
    window.location.hash = to;
  }, address);
  const until = Date.now() + LONGEST;
  for (let quiet = 0; quiet < 5; ) {
    if (Date.now() > until) return false;
    await page.waitForTimeout(60);
    const loading = await page.getByRole("status", { name: "Loading" }).count();
    quiet = running.size || loading ? 0 : quiet + 1;
  }
  return true;
}

test("on a phone, the first page of the site shows the way to the demo at once", async ({
  page,
}) => {
  await page.setViewportSize({ width: 393, height: 659 }); // what Safari leaves on an iPhone 15
  await page.goto("");
  const demo = page.getByRole("link", { name: "Open the demo" });
  await expect(demo).toBeInViewport({ ratio: 1 });
  await demo.click();
  await expect(page.getByText("Demo. Try anything")).toBeVisible();
});

test("what a visitor draws in the video on the first page is followed", async ({ page }) => {
  await page.goto("");
  await page.getByRole("tab", { name: "Follow in a video" }).click();
  const editor = page.frameLocator("iframe");
  await expect(editor.getByRole("switch", { name: "Follow" })).toBeVisible();
  const picture = editor.getByRole("application");
  await picture.scrollIntoViewIfNeeded();
  const { x, y, width, height } = (await picture.boundingBox())!;
  await page.mouse.move(x + width * 0.23, y + height * 0.44); // the large ship
  await page.mouse.down();
  await page.mouse.move(x + width * 0.51, y + height * 0.54, { steps: 5 });
  await page.mouse.up();
  // The model of 30 MB loads first, which takes long while other tests run models of their own.
  await expect(editor.getByText("Following 1 object")).toBeVisible({ timeout: 45_000 });
});

test("every page that a link leads to opens, though there is no server", async ({ browser }) => {
  const seen = new Set(["/?"]);
  const queue = ["/"];
  const wrong = new Set<string>();
  let atWork = 0;
  const work = async () => {
    const page = await browser.newPage();
    const running = new Set<Request>();
    let at = "/";
    const say = (what: string) => wrong.add(`${at.replace(ID, "…")}: ${what.replace(ID, "…")}`);
    page.on("request", (r) => running.add(r));
    page.on("requestfinished", (r) => running.delete(r));
    page.on("requestfailed", (r) => running.delete(r));
    page.on("pageerror", (error) => say(error.message));
    page.on("console", (said) => said.text().includes("not recorded") && say(said.text()));
    page.on("response", (r) => r.status() >= 400 && say(`${r.status()} for ${r.url()}`));
    await page.goto("demo.html");
    while (queue.length || atWork) {
      const next = queue.shift();
      if (!next) {
        await page.waitForTimeout(100); // another one may find more
        continue;
      }
      atWork += 1;
      at = next;
      if (!(await opens(page, next, running))) say("did not finish loading");
      if (await page.getByText("There is nothing at this address").count()) say("is no page");
      const links = await page
        .locator("a[href^='#/']:not([href*='/api/'])")
        .evaluateAll((all) => all.map((a) => a.getAttribute("href")!.slice(1)));
      for (const link of links) {
        if (seen.has(kindOf(link))) continue;
        seen.add(kindOf(link));
        queue.push(link);
      }
      atWork -= 1;
    }
    await page.close();
  };
  await Promise.all([work(), work(), work(), work()]);
  expect([...wrong]).toEqual([]);
  expect(seen.size).toBeGreaterThan(200);
});
