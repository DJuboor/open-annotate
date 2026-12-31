import { expect, type Page, test } from "@playwright/test";

/** Pages that differ only in which one they show. Three of each are enough. */
const ENOUGH = 3;
const ID = /[0-9a-f]{8}-[0-9a-f-]{27}/g;

/** What an address shows, without whose it is: every project counts, but not every task. */
const kindOf = (address: string): string => {
  const { pathname, searchParams } = new URL(address, "http://demo");
  const names = [...new Set(searchParams.keys())].sort();
  const path = pathname.replace(/(?<=\/(tasks|items|schemas|members)\/)[0-9a-f-]{36}/, "…");
  return `${path}?${names.join("&")}`;
};

/** Goes to a page of the app and waits until nothing loads any more. */
async function open(page: Page, address: string): Promise<void> {
  await page.evaluate((to) => {
    window.location.hash = to;
  }, address);
  await page.waitForLoadState("networkidle");
}

test("every page that a link leads to opens, though there is no server", async ({ browser }) => {
  const seen = new Map<string, number>([["/?", 1]]);
  const queue = ["/"];
  const wrong = new Set<string>();
  let running = 0;
  const work = async () => {
    const page = await browser.newPage();
    let at = "/";
    const say = (what: string) => wrong.add(`${at.replace(ID, "…")}: ${what.replace(ID, "…")}`);
    page.on("pageerror", (error) => say(error.message));
    page.on("console", (said) => said.text().includes("not recorded") && say(said.text()));
    page.on("response", (r) => r.status() >= 400 && say(`${r.status()} for ${r.url()}`));
    await page.goto("demo.html");
    while (queue.length || running) {
      const next = queue.shift();
      if (!next) {
        await page.waitForTimeout(100); // another one may find more
        continue;
      }
      running += 1;
      at = next;
      await open(page, next);
      if (await page.getByText("There is nothing at this address").count()) say("is no page");
      const links = await page
        .locator("a[href^='#/']:not([href*='/api/'])")
        .evaluateAll((all) => all.map((a) => a.getAttribute("href")!.slice(1)));
      for (const link of links) {
        const times = (seen.get(kindOf(link)) ?? 0) + 1;
        seen.set(kindOf(link), times);
        if (times <= ENOUGH && !queue.includes(link)) queue.push(link);
      }
      running -= 1;
    }
    await page.close();
  };
  await Promise.all([work(), work(), work(), work()]);
  expect(seen.size).toBeGreaterThan(100);
  expect([...wrong]).toEqual([]);
});
