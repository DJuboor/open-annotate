import { createBrowserRouter } from "react-router";
import { sendLeftBehind } from "@/editor/later";
import { routes } from "./router";
import { start } from "./start";

start(createBrowserRouter(routes));
void sendLeftBehind();
window.addEventListener("online", () => void sendLeftBehind());
