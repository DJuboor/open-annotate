// Runs before the first paint, so the page never flashes in the wrong theme. See src/lib/theme.ts.
(() => {
  const wanted = localStorage.getItem("oa-theme");
  const dark =
    wanted === "dark" || (wanted !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
})();

// Browsers before Chrome 120, Firefox 132 and Safari 17 lack one of these, and more that the app is
// made with. It would stay empty there, or break in the middle of work.
if (!("canParse" in URL && "requestVideoFrameCallback" in HTMLVideoElement.prototype))
  document.addEventListener("readystatechange", () => {
    const root = document.getElementById("root");
    if (!root || root.childElementCount) return;
    root.id = ""; // the app starts after this, and finds no place for itself
    root.style = "max-width: 32rem; margin: 20vh auto; padding: 0 1.5rem; line-height: 1.6";
    root.textContent =
      "This browser is too old for OpenAnnotate. Update it, or open this page in another one. " +
      "It needs Chrome or Edge 120, Firefox 132, Safari 17, or anything newer.";
  });
