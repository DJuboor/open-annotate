/**
 * The public site: `just site` to work on it, `just build-site` for the files. They work from any
 * host and in any folder. site-samples.py and record-demo.mjs have to run first.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin, runnerImport } from "vite";
import { licenses } from "./vite.config";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const alias = { "@": here("./src") };
/** Where the site will be. Search engines and previews of links need the whole address. */
const ADDRESS = (process.env.OA_SITE_URL ?? "https://openannotate.org").replace(/\/$/, "");

/** What other sites show of a link to a page. */
function previewed(path: string, title: string, description: string): string {
  const meta = (name: string, content: string) =>
    `<meta property="${name}" content="${content}" />`;
  return [
    meta("og:type", "website"),
    meta("og:url", `${ADDRESS}/${path}`),
    meta("og:title", title),
    meta("og:description", description),
    meta("og:image", `${ADDRESS}/social.png`),
    meta("og:image:width", "1200"),
    meta("og:image:height", "630"),
    meta("og:image:alt", "1,868 galaxies, sorted by what they look like. Pink ones are disputed"),
    `<meta name="twitter:card" content="summary_large_image" />`,
  ].join("\n    ");
}

/** Writes the page as HTML into the file, so people can read it before any script runs. */
function prerendered(): Plugin {
  let isBuild = false;
  return {
    name: "prerendered",
    enforce: "post",
    configResolved: ({ command }) => {
      isBuild = command === "build";
    },
    transformIndexHtml: {
      order: "pre",
      async handler(html, { path }) {
        if (path.endsWith("/demo.html")) {
          const about =
            "The whole app with an invented team at work, in your browser, without an account.";
          return html.replace("<!--address-->", previewed("demo", "OpenAnnotate demo", about));
        }
        if (!path.endsWith("site.html")) return html;
        const { module } = await runnerImport<typeof import("./src/site/prerender")>(
          here("./src/site/prerender.tsx"),
          { configFile: false, resolve: { alias }, plugins: [react()], logLevel: "error" },
        );
        const page = module.prerender(readdirSync(here("./.site/samples")));
        const address = [
          `<link rel="canonical" href="${ADDRESS}/" />`,
          previewed(
            "",
            "Data labeling that shows where people disagree",
            "Open source, every feature free. Try the real editors in your browser.",
          ),
        ].join("\n    ");
        return html
          .replace("<!--address-->", address)
          .replace("<!--kinds-->", JSON.stringify(page.kinds))
          .replace("<!--page-->", isBuild ? page.html : "");
      },
    },
    generateBundle(_, bundle) {
      const emit = (fileName: string, source: string) =>
        this.emitFile({ type: "asset", fileName, source });
      const page = bundle["site.html"];
      if (page?.type !== "asset") throw new Error("There is no page");
      // The heading waits for this file otherwise, until the styles are there.
      const font = Object.keys(bundle).find((name) => name.includes("hanken-grotesk-latin-wght"));
      const early = `<link rel="preload" href="./${font}" as="font" type="font/woff2" crossorigin />`;
      emit("index.html", String(page.source).replace("</title>", `</title>\n    ${early}`));
      delete bundle["site.html"];
      emit("robots.txt", `User-agent: *\nAllow: /\nSitemap: ${ADDRESS}/sitemap.xml\n`);
      emit(
        "sitemap.xml",
        `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${ADDRESS}/</loc></url></urlset>\n`,
      );
      const picture = readFileSync(here("./src/site/social.png"));
      this.emitFile({ type: "asset", fileName: "social.png", source: picture });
    },
  };
}

/**
 * What Cloudflare Pages reads. Other hosts can do without it. The only script from elsewhere is the one
 * that Cloudflare adds to count visits (Web Analytics); it reports to the address of the site itself.
 */
const HEADERS = `/*
  Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval' https://static.cloudflareinsights.com; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: credentialless
/assets/*
  Cache-Control: public, max-age=31536000, immutable
/recording/files/*
  Cache-Control: public, max-age=604800
`;
const NOT_FOUND = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width" />
    <title>Page not found · OpenAnnotate</title>
    <style>
      :root { color-scheme: light dark; font: 1.125rem/1.6 system-ui, sans-serif; }
      body { min-height: 80vh; margin: 0 1.5rem; display: grid; place-content: center; }
      a { color: inherit; }
    </style>
  </head>
  <body>
    <h1>There is no page here</h1>
    <p><a href="/">Go to the start of OpenAnnotate</a></p>
  </body>
</html>
`;
const LARGEST = 25 * 1024 * 1024;

/** Makes the files fit for Cloudflare Pages, which takes none over 25 MB. */
function forCloudflare(): Plugin {
  return {
    name: "for-cloudflare",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "_headers", source: HEADERS });
      this.emitFile({ type: "asset", fileName: "404.html", source: NOT_FOUND });
    },
    writeBundle({ dir }) {
      const assets = join(dir!, "assets");
      for (const name of readdirSync(assets)) {
        const path = join(assets, name);
        if (statSync(path).size > LARGEST) writeFileSync(path, gzipSync(readFileSync(path)));
      }
    },
  };
}

export default defineConfig({
  base: "./",
  appType: "mpa", // an address that is not there is an error here as well, and not the first page
  publicDir: ".site",
  plugins: [react(), tailwindcss(), prerendered(), licenses(), forCloudflare()],
  resolve: { alias },
  build: {
    outDir: "dist-site",
    target: "es2023",
    chunkSizeWarningLimit: 900,
    rollupOptions: { input: ["site.html", "site-demo.html", "demo.html"] },
  },
  worker: { format: "es" },
});
