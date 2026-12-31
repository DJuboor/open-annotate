import { type Theme, useTheme } from "@/lib/theme";
import { PictureChoices, PictureTile } from "../steps";

const THEMES: [Theme, string][] = [
  ["light", "Light"],
  ["dark", "Dark"],
  ["system", "As the system"],
];

/** Light, dark or as the system, chosen from small pictures of the app. */
export function Appearance() {
  const { theme, setTheme } = useTheme();
  return (
    <PictureChoices label="Theme" className="grid grid-cols-3 gap-4 max-sm:gap-3">
      {THEMES.map(([value, name]) => (
        <PictureTile key={value} name={name} on={theme === value} onPick={() => setTheme(value)}>
          <span
            aria-hidden
            className="relative block aspect-16/10 overflow-hidden rounded-md shadow-card"
          >
            <App theme={value === "dark" ? "dark" : "light"} />
            {value === "system" && (
              <span className="absolute inset-0 [clip-path:polygon(62%_0,100%_0,100%_100%,38%_100%)]">
                <App theme="dark" />
              </span>
            )}
          </span>
        </PictureTile>
      ))}
    </PictureChoices>
  );
}

/** The project page, drawn with the colors of a theme. */
function App({ theme }: { theme: "light" | "dark" }) {
  return (
    <span data-theme={theme} className="absolute inset-0 flex bg-ground p-[3%] pl-0">
      <span className="flex w-[13%] flex-col items-center gap-[7%] pt-[4%]">
        <span className="h-[9%] w-[34%] rounded-full bg-ink" />
        <span className="h-[7%] w-[56%] rounded-full bg-accent-soft" />
        <span className="h-[7%] w-[34%] rounded-full bg-line-2" />
        <span className="h-[7%] w-[34%] rounded-full bg-line-2" />
      </span>
      <span className="flex-1 rounded-[6px] bg-canvas p-[5%] shadow-card">
        <span className="flex items-center justify-between">
          <span className="h-2 w-[34%] rounded-full bg-ink max-sm:h-1.5" />
          <span className="h-3 w-[18%] rounded-full bg-ink max-sm:h-2" />
        </span>
        <span className="mt-[5%] block h-1 w-[52%] rounded-full bg-ink-4" />
        <span className="mt-[8%] grid grid-cols-3 gap-[4%]">
          {["bg-accent", "bg-accent-soft", "bg-pressed"].map((color) => (
            <span key={color} className="block">
              <span className={`block aspect-4/3 rounded-[4px] ${color}`} />
              <span className="mt-[12%] block h-1 w-3/4 rounded-full bg-ink-3" />
            </span>
          ))}
        </span>
      </span>
    </span>
  );
}
