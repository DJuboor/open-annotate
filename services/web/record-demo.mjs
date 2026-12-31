/**
 * Records an installation with invented work, so that people can try the whole app on the public site
 * with no server behind it: `node record-demo.mjs`, in about two minutes. src/site/app answers from it.
 *
 * It asks everything that can be asked about every project, dataset, item and task. Most of that
 * follows from the description of the API, so a new page needs a change here only when it sends
 * parameters, which ASKED names.
 *
 * .site/recording has a file for each project and dataset, for a sixteenth of all tasks and of all
 * items, and start.json for the rest. In each, answers are kept under what was asked.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installation, OWNER, PASSWORD } from "./installation.mjs";

const OUT = join(import.meta.dirname, ".site/recording");
const AT_ONCE = 12; // requests
/** What a demo cannot use: ways to sign in, and files that are made to be downloaded. */
const LEFT_OUT =
  /^\/(auth\/sso|sso|storage|webhooks|jobs|invitations|browser-models)|\.\w+$|\/(download|file|complete|start|metadata|callback)$/;
/** What people look for, beside the names of all classes and answers. */
const WORDS = `airplane, animal, asphalt, bay, beach, bird, blue, boat, boats in the water, bridge, brown,
  building, bus, car, cars, cattle, city, cliff, coast, container, court, crop, crossroads, dark, desert, dirt,
  dock, dog, empty field, farm, field, football, forest, garden, grass, green, highway, hill, horse, house,
  houses, industrial, island, lake, lawn, marina, mountain, mud, ocean, palm trees, park, parking, path, pier,
  planes on a runway, plane, plants, plowed field, pond, pool, port, railway, red roof, red roofs, road, rock,
  roof, roofs, row of houses, sand, sea, ship, shore, snow, soccer, sports, square, stadium, street,
  swimming pool, tank, tennis, town, traffic, trailer, train, tree, trees, truck, urban, village, warehouse,
  water, waves, white, wood, yard`;

/** The day this many days from today, as pages write it into a question. */
const day = (from) => {
  const at = new Date();
  at.setDate(at.getDate() + from);
  const two = (n) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
};
/** Periods, by how many days ago they began. The demo is looked at later, and moves them along. */
const PERIODS = [...Array(31).keys()].map((n) => ({ since: -n, until: 0 }));

/** The parameters that pages send, for the routes where the answer depends on them. */
const ASKED = {
  "/orgs/{org_id}/projects": () => [{}, { archived: true }],
  "/orgs/{org_id}/report": () => PERIODS,
  "/orgs/{org_id}/audit": ({ projects, people }) => [
    {},
    ...projects.map((p) => ({ project_id: p.id })),
    ...people.map((actor_id) => ({ actor_id })),
  ],
  "/orgs/{org_id}/example-item": ({ projects }) =>
    projects.flatMap((p) => {
      const chat = p.modality === "chat" ? { responses: 0, context: false } : {};
      const compared = p.modality === "chat" ? [{ responses: 2, context: false }] : [];
      return [chat, ...compared].flatMap((more) =>
        [0, 1, 2].flatMap((skip) => [
          { modality: p.modality, skip, ...more },
          { modality: p.modality, skip, ...more, project_id: p.id },
        ]),
      );
    }),
  "/projects/{project_id}/stats": () => [{}, { since: -27 }, { since: -29 }, ...PERIODS],
  "/projects/{project_id}/doubts/tasks": ({ of }) => of.doubts.map((doubt) => ({ doubt })),
  "/projects/{project_id}/differences": ({ of, people }) => [
    {},
    ...of.mixed,
    ...of.gold.map((task_id) => ({ against: "gold", task_id })),
    ...people.flatMap((user_id) => [
      { against: "gold", user_id, since: -29, until: 0 },
      { against: "final", user_id, since: -29, until: 0 },
      { against: "people", user_id },
    ]),
  ],
  "/projects/{project_id}/returns": ({ people }) =>
    people.map((user_id) => ({ user_id, since: -29, until: 0 })),
  "/projects/{project_id}/evaluation": ({ of }) =>
    of.origins.flatMap((origin) =>
      [0.3, 0.5, 0.7, 0.75, 0.9].map((iou) => ({ origin, iou, min_confidence: 0 })),
    ),
  "/projects/{project_id}/first-pass": ({ of }) =>
    of.origins.flatMap((origin) =>
      [0.8, 0.9, 0.95, 0.98, 0.99].map((goal) => ({ origin, goal, blind_percent: 5 })),
    ),
  "/projects/{project_id}/map/layers": ({ of }) => of.maps.map((map_id) => ({ map_id })),
  "/projects/{project_id}/map/layer": ({ of }) => of.layers,
  "/datasets/{dataset_id}/map/layers": ({ of }) => of.maps.map((map_id) => ({ map_id })),
  "/datasets/{dataset_id}/map/layer": ({ of }) => of.layers,
};

/** The name under which an answer is kept. src/site/app/recording.ts makes the same. */
const keyOf = (path, query = {}) => {
  const given = Object.entries(query)
    .filter(([, value]) => value !== false)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return path + given.map(([name, value], i) => `${i ? "&" : "?"}${name}=${value}`).join("");
};

const { base, stop } = await installation();
try {
  await record(await signIn(base));
} finally {
  await stop();
}

async function signIn(base) {
  const body = JSON.stringify({ email: OWNER, password: PASSWORD });
  const headers = { "content-type": "application/json", origin: base };
  const entered = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers, body });
  const cookie = entered.headers.getSetCookie().map((c) => c.split(";")[0]);
  const waiting = [];
  let running = 0;
  /** Asks the server, a few at a time. With a body it posts. */
  return async (path, body, read) => {
    if (running >= AT_ONCE) await new Promise((go) => waiting.push(go));
    running += 1;
    try {
      const more = body && { method: "POST", body: JSON.stringify(body) };
      const answer = await fetch(new URL(path, base), {
        headers: { ...headers, cookie: cookie.join("; ") },
        ...more,
      });
      if (!answer.ok) throw new Error(`${path} answered ${answer.status} ${await answer.text()}`);
      if (read === "bytes") return Buffer.from(await answer.arrayBuffer());
      const isJson = answer.headers.get("content-type").includes("json");
      return isJson ? await answer.json() : await answer.text(); // such as a label schema as YAML
    } finally {
      running -= 1;
      waiting.shift()?.();
    }
  };
}

async function record(ask) {
  /** Waits for what the server still counts, and takes all pages of a list, as if it had one. */
  const get = async (path) => {
    for (;;) {
      const answer = await ask(`/api/v1${path}`);
      if (answer?.refreshing) {
        await new Promise((go) => setTimeout(go, 500));
        continue;
      }
      if (!Array.isArray(answer?.items) || !answer.next) return answer;
      const [route, query] = path.split("?");
      const after = new URLSearchParams(query);
      after.set("after", answer.next);
      const rest = await get(`${route}?${after}`);
      return { ...answer, items: [...answer.items, ...rest.items], next: null };
    }
  };
  const post = (path, body) => ask(`/api/v1${path}`, body);
  const files = {};
  const keep = (file, key, answer) => {
    files[file] ??= {};
    files[file][key] = answer;
  };

  const org = (await get("/me")).organizations[0].id;
  const [projects, datasets, schemas, members, { paths }] = await Promise.all(
    ["projects", "datasets", "ontologies", "members"]
      .map((what) => get(`/orgs/${org}/${what}`))
      .concat(get("/openapi.json")),
  );
  const listOf = (answer) => (Array.isArray(answer) ? answer : answer.items);
  const known = {
    org_id: [org],
    project_id: listOf(projects).map((p) => p.id),
    dataset_id: listOf(datasets).map((d) => d.id),
    ontology_id: listOf(schemas).map((s) => s.id),
    user_id: listOf(members).map((m) => m.user.id),
  };

  await sendAgain(listOf(datasets).find((d) => d.name === "Animals").id);

  /** What there is in every project and dataset to ask about. */
  const inside = {};
  const layersOf = async (kind, id, maps) => {
    const all = maps.map(async (map_id) => {
      const layers = await get(`/${kind}/${id}/map/layers?map_id=${map_id}`);
      return layers.map(({ by }) => ({ map_id, by }));
    });
    return (await Promise.all(all)).flat();
  };
  await Promise.all([
    ...known.project_id.map(async (id) => {
      const [found, doubts, differences, gold, origins] = await Promise.all(
        ["maps", "doubts", "differences", "gold", "evaluations"].map((what) =>
          get(`/projects/${id}/${what}`),
        ),
      );
      const maps = found.flatMap(({ map }) => map?.id ?? []);
      inside[id] = {
        maps,
        layers: await layersOf("projects", id, maps),
        doubts: doubts.doubts.map((d) => d.id),
        mixed: differences.mixups.map(({ question_id, a, b }) =>
          question_id ? { question_id, a, b } : { a, b },
        ),
        gold: gold.map((g) => g.task.id),
        origins: origins.map((o) => o.origin),
      };
    }),
    ...known.dataset_id.map(async (id) => {
      const { map } = await get(`/datasets/${id}/map`);
      const maps = map ? [map.id] : [];
      inside[id] = { maps, layers: await layersOf("datasets", id, maps) };
    }),
  ]);
  known.dataset_map_id = [...new Set(known.dataset_id.flatMap((id) => inside[id].maps))];

  // --- All that is asked with an address ---

  const routes = Object.keys(paths)
    .filter((path) => paths[path].get)
    .map((path) => path.replace("/api/v1", ""));
  const asking = [];
  for (const route of routes) {
    const names = [...route.matchAll(/{(\w+)}/g)].map(([, name]) => name);
    if (LEFT_OUT.test(route) || names.some((name) => !known[name])) continue;
    let places = [route];
    for (const name of names)
      places = places.flatMap((path) => known[name].map((id) => path.replace(`{${name}}`, id)));
    const needs = paths[`/api/v1${route}`].get.parameters?.some(
      (p) => p.in === "query" && p.required,
    );
    if (needs && !ASKED[route]) continue;
    for (const path of places) {
      const [, kind, id] = path.split("/");
      const file = ["projects", "datasets"].includes(kind) ? id : "start";
      const about = { projects: listOf(projects), people: known.user_id, of: inside[id] };
      for (const query of ASKED[route]?.(about) ?? [{}]) {
        const days = ["since", "until"].filter((name) => name in query);
        const sent = {
          ...query,
          ...Object.fromEntries(days.map((name) => [name, day(query[name])])),
        };
        asking.push(
          get(`${path}?${new URLSearchParams(sent)}`).then(
            (answer) => keep(file, keyOf(path, query), answer),
            (error) => {
              if (!/answered 4\d\d/.test(error.message)) throw error; // it does not have this
              console.log(error.message.slice(0, 200));
            },
          ),
        );
      }
    }
  }
  await Promise.all(asking);

  // --- Every item and every task ---

  const pages = async (path, body, next) => {
    const all = [];
    for (let after = {}; after; ) {
      const page = await post(path, { ...body, ...after });
      all.push(...page.items);
      after = next(page, all.length);
    }
    return all;
  };
  const isFor = (path) => (route) => route.startsWith(`${path}/`) || route === path;
  const about = (kind) =>
    routes
      .filter(isFor(`/${kind}s/{${kind}_id}`))
      .filter((r) => !/{\w+}.*{/.test(r) && !LEFT_OUT.test(r));
  const askAbout = (kind, id) =>
    about(kind).map(async (route) => {
      const path = route.replace(`{${kind}_id}`, id);
      keep(`${kind}s-${id.at(-1)}`, path, await get(path));
    });

  await Promise.all([
    ...known.dataset_id.map(async (id) => {
      const rows = await pages(
        `/datasets/${id}/items/query`,
        { filter: {}, limit: 200 },
        (page, n) => (page.items.length < 200 ? null : { offset: n }),
      );
      keep(id, "rows", rows);
      await Promise.all(rows.flatMap((item) => askAbout("item", item.id)));
      for (const map_id of inside[id].maps) await recordMap(id, map_id, rows);
    }),
    ...known.project_id.map(async (id) => {
      const next = (page) => page.next && { after: page.next };
      const all = { filter: {}, limit: 100 };
      const [rows, cards, read] = await Promise.all([
        pages(`/projects/${id}/tasks/query`, all, next),
        pages(`/projects/${id}/tasks/cards`, all, next),
        pages(`/projects/${id}/tasks/read`, all, next),
      ]);
      const places = new Map();
      for (const map_id of inside[id].maps)
        for (const item of await itemsOn("projects", id, map_id)) places.set(item.id, item.n);
      keep(id, "rows", rows);
      keep(
        id,
        "cards",
        cards.map((card) => ({ ...card, n: places.get(card.id) ?? null })),
      );
      const classes = read.map((t) => [t.id, [...new Set(t.labels.map((l) => l.class_id))]]);
      keep(id, "classes", Object.fromEntries(classes));
      await Promise.all(rows.flatMap((task) => askAbout("task", task.id)));
    }),
  ]);

  /** Sends some photos of a dataset a second time, and others smaller, so that it has duplicates. */
  async function sendAgain(id) {
    const { items } = await post(`/datasets/${id}/items/query`, { filter: {}, limit: 5 });
    const again = items.map(async ({ id: item, key, thumb_url, metadata }, i) => {
      if (i < 3) return { key: `phone/${key}`, uri: (await get(`/items/${item}`)).uri, metadata };
      const small = await ask(thumb_url, undefined, "bytes");
      const name = `small/${key.replace(/\.\w+$/, ".webp")}`;
      const files = [{ name, size: small.length }];
      const [{ url, uri, headers }] = await post(`/datasets/${id}/uploads`, { files });
      const sent = await fetch(new URL(url, base), { method: "PUT", headers, body: small });
      if (!sent.ok) throw new Error(`${name} could not be sent: ${sent.status}`);
      return { key: name, uri, metadata };
    });
    await post(`/datasets/${id}/items`, { items: await Promise.all(again) });
    const until = async (isSo) => {
      for (let i = 0; !(await isSo()); i++) {
        if (i > 120) throw new Error("The photos that were sent again are not on the map");
        await new Promise((go) => setTimeout(go, 500));
      }
    };
    const waiting = () => post(`/datasets/${id}/items/count`, { state: "processing" });
    await until(async () => !(await waiting()).count);
    await post(`/datasets/${id}/map`, {});
    await until(async () => {
      const { placed, possible, job } = await get(`/datasets/${id}/map`);
      return placed === possible && !job;
    });
  }

  async function itemsOn(kind, id, map_id) {
    const { count } = await get(`/dataset-maps/${map_id}/points`);
    const parts = [];
    for (let from = 0; from < count; from += 200) {
      const points = [...Array(Math.min(200, count - from)).keys()].map((n) => from + n);
      parts.push(post(`/${kind}/${id}/map/items`, { map_id, points }));
    }
    return (await Promise.all(parts)).flat();
  }

  /** The items of a map, and what a search finds there: like each item, and for all words. */
  async function recordMap(dataset, map_id, rows) {
    keep(dataset, "cards", await itemsOn("datasets", dataset, map_id));
    const find = async (file, key, body) => {
      const { closeness, best, named } = await post(`/datasets/${dataset}/map/find`, {
        map_id,
        ...body,
      });
      keep(file, key, { closeness, best, named });
    };
    const names = known.project_id.flatMap((id) =>
      namesIn(files[id][`/projects/${id}`].label_schema),
    );
    const words = new Set([...WORDS.split(/,\s+/), ...names]);
    await Promise.all([
      ...rows.map(({ id }) => find(`items-${id.at(-1)}`, `like ${id}`, { like: id })),
      ...[...words].map((word) => find(`words-${map_id}`, word, { q: word })),
    ]);
  }

  // --- The tasks that can be done, as whoever takes them gets them. This changes them, so it is last ---

  const open = known.project_id
    .flatMap((id) => files[id].rows)
    .filter((t) => ["todo", "review"].includes(t.state));
  for (const { id, state } of open) {
    const stage = state === "review" ? "review" : "annotate";
    // Somebody else may have it.
    const taken = await post(`/tasks/${id}/claim`, { stage }).catch(() => null);
    if (taken) keep(`tasks-${id.at(-1)}`, `claim ${id}`, taken);
  }

  // --- Writing all of it down, with the pictures and files in it ---

  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(join(OUT, "files"), { recursive: true });
  const recorded_at = new Date().toISOString();
  const media = new Map();
  const local = (address) => {
    const path = new URL(address, base).pathname;
    if (!media.has(path)) {
      const name = decodeURIComponent(path.split("/").at(-1));
      const key = path.split("/").at(-2).slice(0, 12);
      media.set(path, { address, name: `${key}-${name.replace(/[^\w.-]/g, "_")}` });
    }
    return `recording/files/${media.get(path).name}`;
  };
  // Pictures in instructions stand in the middle of a text.
  const FILES = /(?<=")\/files\/[^"]+|\/api\/v1\/projects\/[^"\s)]+\/pictures\/[\w.]+/g;
  let size = 0;
  for (const [name, answers] of Object.entries(files)) {
    const text = JSON.stringify({ recorded_at, ...answers }).replace(FILES, local);
    size += text.length;
    writeFileSync(join(OUT, `${name}.json`), text);
  }
  await Promise.all(
    [...media.values()].map(async ({ address, name }) => {
      const bytes = await ask(address, undefined, "bytes");
      size += bytes.length;
      writeFileSync(join(OUT, "files", name), bytes);
    }),
  );
  const count = Object.keys(files).length + media.size;
  console.log(`Recorded ${rowsIn(files)} tasks in ${count} files, ${Math.round(size / 1e6)} MB`);

  function rowsIn(files) {
    return known.project_id.reduce((sum, id) => sum + files[id].rows.length, 0);
  }
}

/** What the classes and answers of a label schema are called. */
function namesIn({ classes = [], questions = [] }) {
  const all = [...classes, ...questions.flatMap((q) => q.options ?? [])];
  return all.map((one) => one.name.toLowerCase());
}
