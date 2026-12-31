/** "Chrome on macOS", from what a browser says about itself. */
export function deviceName(userAgent: string | null): string {
  const ua = userAgent ?? "";
  // Most browsers also claim to be others, so the most specific name comes first.
  const browser = [
    [/Edg(e|A|iOS)?\//, "Edge"],
    [/OPR\//, "Opera"],
    [/SamsungBrowser\//, "Samsung Internet"],
    [/(Firefox|FxiOS)\//, "Firefox"],
    [/(Chrome|CriOS|HeadlessChrome)\//, "Chrome"],
    [/Version\/.*Safari\//, "Safari"],
  ].find(([pattern]) => (pattern as RegExp).test(ua))?.[1];
  const system = [
    [/iPhone|iPod/, "iPhone"],
    [/iPad/, "iPad"],
    [/Android/, "Android"],
    [/CrOS/, "ChromeOS"],
    [/Windows/, "Windows"],
    [/Mac OS X|Macintosh/, "macOS"],
    [/Linux|X11/, "Linux"],
  ].find(([pattern]) => (pattern as RegExp).test(ua))?.[1];
  if (browser && system) return `${browser} on ${system}`;
  return String(browser ?? system ?? "Unknown device");
}
