import "./site.css";
import "./sections.css";
import "@/lib/theme";
import { createRoot, hydrateRoot } from "react-dom/client";
import { keepUpWithTranslation } from "@/lib/translated";
import type { Kind } from "./kinds";
import { Page } from "./Page";

keepUpWithTranslation();
const root = document.getElementById("root")!;
const kinds: Kind[] = JSON.parse(document.getElementById("kinds")!.textContent);
const page = <Page kinds={kinds} />;
// The build writes the page into the file, so there is something to read before scripts run.
if (root.childElementCount) hydrateRoot(root, page);
else createRoot(root).render(page);
