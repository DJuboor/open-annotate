import { createHmac } from "node:crypto";
import { expect, type Page, test } from "./world";

/** The six digits that an authenticator app shows right now for a key (RFC 6238). */
function digits(key: string): string {
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...key.replace(/\s/g, "")]
    .map((letter) => letters.indexOf(letter).toString(2).padStart(5, "0"))
    .join("");
  const secret = Buffer.from(bits.match(/.{8}/g)!.map((byte) => Number.parseInt(byte, 2)));
  const time = Buffer.alloc(8);
  time.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const hash = createHmac("sha1", secret).update(time).digest();
  const number = hash.readUInt32BE(hash[19]! & 15) & 0x7fffffff;
  return String(number % 1_000_000).padStart(6, "0");
}

/** Types what the app on the phone would show for the key on the page. */
async function typeCode(page: Page): Promise<void> {
  const key = await page.locator("code").textContent();
  await page.getByLabel("Code that the app shows").fill(digits(key!));
}

test("everybody sets up two-step sign-in once the organization asks for it", async ({ world }) => {
  const mira = await world.person("Mira", "owner");
  const lena = await world.person("Lena", "annotator");

  // An owner without it would lock themselves out, so theirs comes first.
  await mira.page.goto("/settings/sign-in");
  await mira.page.getByRole("link", { name: "Your account" }).click();
  await mira.page.getByRole("button", { name: "Turn on" }).click();
  await typeCode(mira.page);
  await mira.page.getByRole("button", { name: "Turn on" }).click();
  await mira.page.getByRole("button", { name: "I have saved them" }).click();
  await mira.page.goto("/settings/sign-in");
  await mira.page.getByRole("switch", { name: "Require two-step sign-in" }).click();
  await mira.page.getByRole("button", { name: "Require it" }).click();
  await expect(mira.page.getByText("Waiting for 2 members to set it up")).toBeVisible();

  await lena.page.goto("/projects");
  await expect(lena.page.getByRole("heading", { name: "Set up two-step sign-in" })).toBeVisible();
  await lena.page.getByRole("button", { name: "Set it up" }).click();
  await typeCode(lena.page); // the sixth digit sends it
  await expect(lena.page.getByRole("heading", { name: "Save your recovery codes" })).toBeVisible();
  await lena.page.getByRole("button", { name: "I have saved them" }).click();
  await expect(lena.page.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();

  // Lena loses her phone and her recovery codes. Mira lets her begin again.
  await mira.page.goto("/members");
  await mira.page.getByRole("main").getByText("Lena").first().click();
  await mira.page.getByRole("button", { name: "Turn off two-step sign-in…" }).click();
  await mira.page.getByRole("button", { name: "Turn off", exact: true }).click();
  await expect(mira.page.getByText("Lena signs in with a password only now")).toBeVisible();
  await lena.page.goto("/projects");
  await expect(lena.page.getByRole("heading", { name: "Set up two-step sign-in" })).toBeVisible();
});
