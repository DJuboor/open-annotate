/// <reference types="vitest/config" />
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

// The server compares the host of a request with where it came from, so it is passed on.
const api = { target: process.env.OA_API_URL ?? "http://127.0.0.1:8080", changeOrigin: false };

/** Vite lists the packages whose scripts a page loads. These are fonts, and what workers load. */
const NOT_LISTED = [
  "@fontsource-variable/hanken-grotesk",
  "@fontsource-variable/jetbrains-mono",
  "onnxruntime-web",
];

/** Writes licenses.txt, because most licenses ask that their text goes along with the code. */
export function licenses(): Plugin {
  const fileName = "licenses.txt";
  return {
    name: "licenses",
    config: () => ({ build: { license: { fileName } } }),
    writeBundle({ dir }) {
      for (const name of NOT_LISTED) {
        const read = (file: string) => readFileSync(`node_modules/${name}/${file}`, "utf8");
        const { version, license } = JSON.parse(read("package.json"));
        const text = existsSync(`node_modules/${name}/LICENSE`) ? `\n${read("LICENSE")}` : "";
        appendFileSync(`${dir}/${fileName}`, `\n## ${name} - ${version} (${license})\n${text}`);
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), licenses()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: {
    proxy: { "/api": api, "/files": api, "/models": api },
    // The same as the server sends, so models in the browser may use threads here too.
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "credentialless",
    },
  },
  build: { target: "es2023", chunkSizeWarningLimit: 900 },
  worker: { format: "es" },
  test: {
    environment: "jsdom",
    setupFiles: ["./tests/setup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
  },
});
