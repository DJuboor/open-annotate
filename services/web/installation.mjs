/** An installation with invented work, for the scripts that take pictures of it or record it. */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const API = join(import.meta.dirname, "../api");
export const PASSWORD = "password-for-pictures";
export const OWNER = "demo@example.com";

/** Starts one that is there until stop() is called, and nowhere afterwards. */
export async function installation() {
  const port = await new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
  const base = `http://127.0.0.1:${port}`;
  const folder = mkdtempSync(join(tmpdir(), "invented-"));
  const env = {
    ...process.env,
    DATABASE_URL: "",
    OA_DATA_DIR: folder,
    OA_PUBLIC_URL: base,
    OA_LOG_LEVEL: "WARNING",
  };
  const options = { cwd: API, env, stdio: ["ignore", "ignore", "inherit"] };
  let server;
  const stop = async () => {
    if (server) {
      const ended = new Promise((resolve) => server.once("exit", resolve));
      server.kill("SIGTERM");
      await ended;
    }
    rmSync(folder, { recursive: true, force: true });
  };
  try {
    const demo = ["run", "openannotate-server", "demo", "--password", PASSWORD];
    if (spawnSync("uv", demo, options).status) throw new Error("The demo could not be made");
    server = spawn("uv", ["run", "openannotate-server", "up", "--port", `${port}`], options);
    for (let i = 0; i < 120; i++) {
      const answer = await fetch(`${base}/readyz`).catch(() => null);
      if (answer?.ok) return { base, stop };
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error("The server did not start");
  } catch (error) {
    await stop();
    throw error;
  }
}
