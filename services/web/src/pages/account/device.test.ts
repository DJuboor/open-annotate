import { expect, test } from "vitest";
import { deviceName } from "./device";

test("browsers are named, although they claim to be others", () => {
  const webkit = "AppleWebKit/537.36 (KHTML, like Gecko)";
  const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";
  const phone = "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X)";
  const names = {
    [`${mac} ${webkit} Chrome/140.0.0.0 Safari/537.36`]: "Chrome on macOS",
    [`${mac} ${webkit} Version/19.0 Safari/605.1.15`]: "Safari on macOS",
    [`Mozilla/5.0 (Windows NT 10.0; Win64) ${webkit} Chrome/140.0 Safari/537.36 Edg/140.0`]:
      "Edge on Windows",
    "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0": "Firefox on Linux",
    [`${phone} ${webkit} Version/19.0 Mobile/15E148 Safari/604.1`]: "Safari on iPhone",
    [`Mozilla/5.0 (Linux; Android 16) ${webkit} Chrome/140.0 Mobile Safari/537.36`]:
      "Chrome on Android",
    "python-httpx/0.28": "Unknown device",
  };
  for (const [ua, name] of Object.entries(names)) expect(deviceName(ua)).toBe(name);
  expect(deviceName(null)).toBe("Unknown device");
});
