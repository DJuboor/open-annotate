// In front of the public demo. Cloudflare serves the web app from its own files, and starts one
// container when somebody opens a copy of the demo. The container stops when nobody has used it for
// a while, and with it goes everything that visitors did.
import { DurableObject } from "cloudflare:workers";
import models from "./pages/models.json";
import status from "./pages/status.json";

// As long as openannotate_server/visits.py keeps the copy of somebody who went away.
const IDLE = 15 * 60_000; // milliseconds
// A month has 1 TB without further costs. After this much the demo is closed until tomorrow.
const MOST_A_DAY = 30e9; // bytes

const refuse = (status, code, message) => Response.json({ code, message }, { status });
const opensCopy = (request) =>
  request.method === "POST" && new URL(request.url).pathname === "/api/v1/auth/visit";

/** Sends a file of a model that runs in the browser. Cloudflare has it in parts of 25 MiB. */
function sendModel(name, env) {
  const { readable, writable } = new FixedLengthStream(models.sizes[name]);
  const join = async () => {
    for (let i = 0; i * models.part < models.sizes[name]; i++) {
      const part = await env.ASSETS.fetch(`http://demo/models/${name}.${i}`);
      await part.body.pipeTo(writable, { preventClose: true });
    }
    await writable.close();
  };
  join().catch((error) => writable.abort(error));
  const headers = {
    "cache-control": "public, max-age=31536000, immutable",
    "content-type": "application/octet-stream",
  };
  return new Response(readable, { headers });
}

export default {
  async fetch(request, env) {
    const { origin, pathname } = new URL(request.url);
    if (pathname === "/api/v1/auth/status") return Response.json({ ...status, public_url: origin });
    const model = pathname.split("/api/v1/browser-models/")[1];
    if (Object.hasOwn(models.sizes, model)) return sendModel(model, env);
    // Programs that try every address on the internet come all day. They start nothing.
    const hasCopy = /(^|; )oa_session=/.test(request.headers.get("cookie") ?? "");
    if (hasCopy || opensCopy(request)) {
      // In the east of North America, wherever the first visitor is.
      return env.DEMO.getByName("demo", { locationHint: "enam" }).fetch(request);
    }
    if (pathname.startsWith("/api/")) return refuse(401, "not_signed_in", "Sign in to continue");
    return env.ASSETS.fetch(request);
  },
};

/** The one container, so there is never a second one to pay for. */
export class Demo extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // This object can be made anew while its container goes on.
    if (ctx.container.running) {
      ctx.blockConcurrencyWhile(() => ctx.container.setInactivityTimeout(IDLE));
    }
  }

  async fetch(request) {
    const { container } = this.ctx;
    const { origin, pathname, search } = new URL(request.url);
    if (this.sentToday() > MOST_A_DAY) {
      const message = "So many people were here today that the demo is closed until tomorrow";
      return refuse(503, "demo_closed", message);
    }
    if (!container.running) {
      if (!opensCopy(request)) return refuse(401, "not_signed_in", "Your session has ended");
      container.start({
        image: container.images.demo,
        instance: { vcpu: 1, memoryMib: 2048, diskMb: 6000 }, // 40 visitors take half of it
        enableInternet: false,
        env: { OA_PUBLIC_URL: origin, FORWARDED_ALLOW_IPS: "*", OA_LOG_LEVEL: "WARNING" },
      });
      await container.setInactivityTimeout(IDLE);
    }
    if (opensCopy(request)) await this.isUp();
    const passed = new Request(`http://demo${pathname}${search}`, request);
    passed.headers.set("x-forwarded-for", request.headers.get("cf-connecting-ip"));
    const [port, again] = [container.getTcpPort(8080), passed.clone()];
    try {
      // A few connections in a thousand are lost before the server has the request.
      const answer = await port.fetch(passed).catch(() => port.fetch(again));
      // What is compressed on its way does not say how much it is. All of that is below 1 MB.
      this.sentToday(Number(answer.headers.get("content-length") ?? (answer.body ? 1e6 : 0)));
      return answer;
    } catch (error) {
      console.error(request.method, pathname, error);
      return refuse(503, "demo_away", "The demo does not answer. Try again in a minute");
    }
  }

  /** Waits until the server in the container answers, for a minute at most. */
  async isUp() {
    for (let i = 0; i < 300 && this.ctx.container.running; i++) {
      try {
        if ((await this.ctx.container.getTcpPort(8080).fetch("http://demo/healthz")).ok) return;
      } catch {} // nothing listens yet
      await scheduler.wait(200);
    }
  }

  /** Adds to the bytes that were sent today, and returns them. */
  sentToday(more = 0) {
    const day = new Date().toDateString();
    const before = this.ctx.storage.kv.get("sent");
    const bytes = (before?.day === day ? before.bytes : 0) + more;
    if (more) this.ctx.storage.kv.put("sent", { day, bytes });
    return bytes;
  }
}
