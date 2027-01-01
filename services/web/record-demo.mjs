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
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installation, OWNER, PASSWORD, waitingTalks } from "./installation.mjs";

const OUT = join(import.meta.dirname, ".site/recording");
const AT_ONCE = 12; // requests
/** What a demo cannot use: ways to sign in, and files that are made to be downloaded. rest.ts answers sound. */
const LEFT_OUT =
  /^\/(auth\/sso|sso|storage|webhooks|jobs|invitations|browser-models)|\.\w+$|\/(download|file|complete|start|metadata|callback|sound)$/;
/** What people look for, beside the names of all classes and answers. */
const WORDS = `airplane, animal, asphalt, bay, beach, bird, blue, boat, boats in the water, bridge, brown,
  building, bus, car, cars, cattle, city, cliff, coast, container, court, crop, crossroads, dark, desert, dirt,
  dock, dog, empty field, farm, field, football, forest, garden, grass, green, highway, hill, horse, house,
  houses, industrial, island, lake, lawn, marina, mountain, mud, ocean, palm trees, park, parking, path, pier,
  planes on a runway, plane, plants, plowed field, pond, pool, port, railway, red roof, red roofs, road, rock,
  roof, roofs, row of houses, sand, sea, ship, shore, snow, soccer, sports, square, stadium, street,
  swimming pool, tank, tennis, town, traffic, trailer, train, tree, trees, truck, urban, village, warehouse,
  water, waves, white, wood, yard`;
/** The same for sounds, for what is said, and for questions. */
const MORE_WORDS = `animal sounds, bark, barking, bell, cash, children, clapping, crackling, delivery, document,
  engine, fee, footsteps in snow, fraud, heavy rain, howling, keyboard, king, love, machine, meow, money, motor,
  music, night, passport, password, payment, phone, prayer, science, singing, storm, story, talking, ticking,
  travel, war, whistle, wind`;

/** The day this many days from today, as pages write it into a question. */
const day = (from) => {
  const at = new Date();
  at.setDate(at.getDate() + from);
  const two = (n) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
};
/** Periods, by how many days ago they began. The demo is looked at later, and moves them along. */
const PERIODS = [...Array(31).keys()].map((n) => ({ since: -n, until: 0 }));

/** How much has to overlap, and how sure a model has to be. The demo takes what comes closest. */
const MEASURED = [
  ...[0.5, 0.3, 0.7, 0.75, 0.9].map((iou) => ({ iou, min_confidence: 0 })),
  ...[4, 6, 7, 8, 9].map((n) => ({ iou: 0.5, min_confidence: n / 10 })),
];

/** The parameters that pages send, for the routes where the answer depends on them. */
const ASKED = {
  "/orgs/{org_id}/projects": () => [{}, { archived: true }],
  // Of one project or person the longest period, which the demo cuts to the one that was asked for.
  "/orgs/{org_id}/report": ({ projects, people }) => [
    ...PERIODS,
    ...[{}, ...people.map((user_id) => ({ user_id }))].flatMap((of) =>
      [{}, ...projects.map((p) => ({ project_id: p.id }))].map((and) => ({
        ...{ ...PERIODS.at(-1), ...of, ...and },
      })),
    ),
  ],
  "/orgs/{org_id}/audit": ({ projects }) => [{}, ...projects.map((p) => ({ project_id: p.id }))],
  "/ontologies/{ontology_id}/code": () => [{ format: "yaml" }, { format: "json" }],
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
  "/projects/{project_id}/differences": ({ of }) => of.differences,
  "/projects/{project_id}/preferred-models": ({ of }) => [{}, ...of.splits.map((by) => ({ by }))],
  "/projects/{project_id}/returns": ({ people }) =>
    people.map((user_id) => ({ user_id, since: -29, until: 0 })),
  "/projects/{project_id}/evaluation": ({ of }) =>
    of.origins.flatMap((origin) => MEASURED.map((how) => ({ origin, ...how }))),
  "/projects/{project_id}/evaluation/tasks": ({ of }) => of.cells,
  "/projects/{project_id}/first-pass": ({ of }) =>
    of.origins.flatMap((origin) =>
      [0.8, 0.9, 0.95, 0.98, 0.99].map((goal) => ({ origin, goal, blind_percent: 5 })),
    ),
  // Recordings have a map for each way to compare them: by voice, by words and by sound.
  "/projects/{project_id}/maps": ({ of }) => [{}, ...of.ways.map((way) => ({ way }))],
  "/datasets/{dataset_id}/map": ({ of }) => [{}, ...of.ways.map((way) => ({ way }))],
  "/projects/{project_id}/map/layers": ({ of }) => of.maps.map((map_id) => ({ map_id })),
  "/projects/{project_id}/map/layer": ({ of }) => of.layers,
  "/datasets/{dataset_id}/map/layers": ({ of }) => of.maps.map((map_id) => ({ map_id })),
  "/datasets/{dataset_id}/map/layer": ({ of }) => of.layers,
};

/** What is sent for it: days as dates. */
const sentFor = (query) => {
  const all = Object.entries(query).map(([name, value]) => [
    name,
    ["since", "until"].includes(name) ? day(value) : value,
  ]);
  return new URLSearchParams(all);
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
  const onMap = new Map(); // the items of each map, which several of the parts below need
  /** The ways to compare what is in a project or dataset, and the map of each, the first one first. */
  const mapsOf = async (path) => {
    const first = [await get(path)].flat();
    const ways = [...new Set(first.flatMap((status) => status.ways.map(({ way }) => way)))];
    const others = await Promise.all(ways.map((way) => get(`${path}?way=${way}`)));
    const ids = [first, ...others].flat().flatMap(({ map }) => map?.id ?? []);
    return { ways, maps: [...new Set(ids)] };
  };
  /** Whom and what people compare, and each thing that is mixed up there. */
  const differencesIn = async (id, { classes, pairs }, gold) => {
    const lately = { since: -29, until: 0 };
    const compared = [
      {},
      ...classes.map(({ class_id }) => ({ class_id })),
      ...pairs.flatMap(({ a, b }) => [
        { user_id: a.id, other_id: b.id },
        { user_id: b.id, other_id: a.id },
      ]),
      ...known.user_id.flatMap((user_id) => [
        { against: "gold", user_id, ...lately },
        { against: "final", user_id, ...lately },
        { against: "people", user_id },
      ]),
    ];
    const all = compared.map(async (of) => {
      const { mixups } = await get(`/projects/${id}/differences?${sentFor(of)}`);
      return [of, ...mixups.map((m) => ({ ...of, ...inQuestion(m), a: m.a, b: m.b }))];
    });
    const known_answers = gold.map((g) => ({ against: "gold", task_id: g.task.id }));
    return [...(await Promise.all(all)).flat(), ...known_answers];
  };
  const inQuestion = ({ question_id }) => (question_id ? { question_id } : {});
  /** The rest stands in the answer about all that is mixed up. */
  const onlyExamples = (answer) => ({ ...answer, classes: [], mixups: [], uses: [] });
  /** What people and a model said about the same thing, each where it is found first. */
  const cellsOf = async (id, origin) => {
    const cells = new Map();
    for (const how of MEASURED) {
      const { mixups, uses } = await get(
        `/projects/${id}/evaluation?${sentFor({ origin, ...how })}`,
      );
      const same = uses.filter((u) => u.both).map((u) => ({ ...u, a: u.id, b: u.id }));
      for (const m of [...mixups, ...same]) {
        const cell = { ...inQuestion(m), truth: m.a, said: m.b };
        const name = JSON.stringify(cell);
        if (!cells.has(name)) cells.set(name, { origin, ...how, ...cell });
      }
    }
    return [...cells.values()];
  };
  await Promise.all([
    ...known.project_id.map(async (id) => {
      const [doubts, quality, gold, origins, preferred] = await Promise.all(
        ["doubts", "quality", "gold", "evaluations", "preferred-models"].map((what) =>
          get(`/projects/${id}/${what}`),
        ),
      );
      const { ways, maps } = await mapsOf(`/projects/${id}/maps`);
      inside[id] = {
        ...{ ways, maps },
        layers: await layersOf("projects", id, maps),
        doubts: doubts.doubts.map((d) => d.id),
        differences: await differencesIn(id, quality, gold),
        origins: origins.map((o) => o.origin),
        cells: (await Promise.all(origins.map((o) => cellsOf(id, o.origin)))).flat(),
        splits: preferred.questions.length ? preferred.splits.map((s) => s.by) : [],
      };
    }),
    ...known.dataset_id.map(async (id) => {
      const { ways, maps } = await mapsOf(`/datasets/${id}/map`);
      inside[id] = { ways, maps, layers: await layersOf("datasets", id, maps) };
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
      const file = ["projects", "datasets"].includes(kind)
        ? id
        : route.endsWith("/report")
          ? "report"
          : "start";
      const about = { projects: listOf(projects), people: known.user_id, of: inside[id] };
      for (const query of ASKED[route]?.(about) ?? [{}]) {
        asking.push(
          get(`${path}?${sentFor(query)}`).then(
            (answer) =>
              keep(file, keyOf(path, query), "a" in query ? onlyExamples(answer) : answer),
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
      const cards = await cardsOn("datasets", id);
      keep(id, "cards", cards);
      keep(id, "places", await placesOf("datasets", id, cards));
      for (const map_id of inside[id].maps) await recordMap(id, map_id);
    }),
    ...known.project_id.map(async (id) => {
      const next = (page) => page.next && { after: page.next };
      const all = { filter: {}, limit: 100 };
      const [rows, cards, read] = await Promise.all([
        pages(`/projects/${id}/tasks/query`, all, next),
        pages(`/projects/${id}/tasks/cards`, all, next),
        pages(`/projects/${id}/tasks/read`, all, next),
      ]);
      keep(id, "rows", rows);
      keep(id, "cards", cards);
      keep(id, "places", await placesOf("projects", id, cards));
      const classes = read.map((t) => [t.id, [...new Set(t.labels.map((l) => l.class_id))]]);
      keep(id, "classes", Object.fromEntries(classes));
      const suggested = await Promise.all(
        idsIn(files[id][`/projects/${id}`].label_schema).map(async (suggested_class_id) => {
          const body = { filter: { suggested_class_id }, limit: 100 };
          return [
            suggested_class_id,
            (await pages(`/projects/${id}/tasks/query`, body, next)).map((t) => t.id),
          ];
        }),
      );
      keep(id, "suggested", Object.fromEntries(suggested));
      await Promise.all(rows.flatMap((task) => askAbout("task", task.id)));
      await recordExports(id);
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

  /** How each format begins, with what the page chooses first, and what the usual parts hold. */
  async function recordExports(id) {
    const project = files[id][`/projects/${id}`];
    const at = `/projects/${id}/exports`;
    const fitting = files.start["/formats"].filter(
      (f) =>
        f.can_export &&
        f.modalities.some((m) => project.format_modalities.includes(m)) &&
        (f.holds_turns || !project.workflow.talk),
    );
    const previews = fitting.map(async ({ id: format }) =>
      keep(id, `export ${format}`, await post(`${at}/preview`, { format })),
    );
    const format = "openannotate";
    const shared = await post(`${at}/keep-together`, { format });
    keep(id, "shared", shared);
    const parts = [
      { train: 0.8, val: 0.2 },
      { train: 0.8, val: 0.1, test: 0.1 },
    ].flatMap((shares) =>
      [null, ...shared.map((s) => s.by)].map(async (keep_together) => {
        const splits = Object.entries(shares).map(([name, share]) => ({ name, share }));
        const options = { splits, keep_together };
        const key = `parts ${splits.length} ${keep_together}`;
        keep(id, key, await post(`${at}/splits`, { format, options }));
      }),
    );
    await Promise.all([...previews, ...parts]);
  }

  /** The items at all points of a map. */
  function itemsOn(kind, id, map_id) {
    const key = `${kind} ${id} ${map_id}`;
    if (!onMap.has(key)) onMap.set(key, readMap(kind, id, map_id));
    return onMap.get(key);
  }

  async function readMap(kind, id, map_id) {
    const { count } = await get(`/dataset-maps/${map_id}/points`);
    const parts = [];
    for (let from = 0; from < count; from += 200) {
      const points = [...Array(Math.min(200, count - from)).keys()].map((n) => from + n);
      parts.push(post(`/${kind}/${id}/map/items`, { map_id, points }));
    }
    return (await Promise.all(parts)).flat();
  }

  /** The items on any map of a dataset. Recordings in which nobody speaks are on that of sounds only. */
  async function cardsOn(kind, id) {
    const all = await Promise.all(inside[id].maps.map((map_id) => itemsOn(kind, id, map_id)));
    return [...new Map(all.flat().map((card) => [card.id, card])).values()];
  }

  /** At which point of each map the items of some cards are, in the order of the cards. */
  async function placesOf(kind, id, cards) {
    const all = inside[id].maps.map(async (map_id) => {
      const at = new Map((await itemsOn(kind, id, map_id)).map((item) => [item.id, item.n]));
      return [map_id, cards.map((card) => at.get(card.id) ?? null)];
    });
    return Object.fromEntries(await Promise.all(all));
  }

  /** What a search finds on a map: like each item, and for all words where words find something. */
  async function recordMap(dataset, map_id) {
    const items = await itemsOn("datasets", dataset, map_id);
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
    const words = new Set([...`${WORDS}, ${MORE_WORDS}`.split(/,\s+/), ...names]);
    await Promise.all([
      ...items.map(({ id }) => find(`items-${id.at(-1)}`, `like ${id} ${map_id}`, { like: id })),
      ...[...words].map((word) => find(`words-${map_id}`, word, { q: word })),
    ]);
  }

  // --- What the built-in models find: in every video, in ECGs, and in pictures with classes that they know ---

  for (const project of known.project_id) {
    const { modality } = files[project][`/projects/${project}`];
    if (!["image", "video", "series"].includes(modality)) continue;
    for (const { id } of files[project].rows) {
      const file = `tasks-${id.at(-1)}`;
      const { finds, model_connection_id } = files[file][`/tasks/${id}/find`];
      if (!finds.length) continue;
      let found;
      if (modality === "image") {
        const body = { model_connection_id, task: "detect", min_confidence: 0.4 };
        found = await post(`/tasks/${id}/predict`, body);
      } else {
        found = await post(`/tasks/${id}/find`, {});
        while (["waiting", "looking"].includes(found.state)) {
          await new Promise((go) => setTimeout(go, 500));
          found = await get(`/tasks/${id}/find`);
        }
        if (found.state !== "done") throw new Error(`Nothing was found in ${id}: ${found.problem}`);
      }
      keep(file, `found ${id}`, found.annotations);
    }
  }

  // --- What the same finder finds for each wording of a class, in the pictures to try words on ---

  for (const project of known.project_id) {
    const { modality, label_schema } = files[project][`/projects/${project}`];
    if (modality !== "image") continue;
    const model = files[project][`/projects/${project}/models`].models.find((m) => m.takes_words);
    const wordings = (label_schema.classes ?? [])
      .filter((c) => c.kinds.some((kind) => ["bbox", "polygon", "mask"].includes(kind)))
      .map((c) => (c.words?.length ? c.words : [c.name]));
    if (!model || !wordings.length) continue;
    // As the page asks: one wording of each class at a time, next to the first ones of the others.
    const rounds = [...Array(Math.max(...wordings.map((words) => words.length))).keys()].map((n) =>
      wordings.map((words) => words[n] ?? words[0]),
    );
    const { pictures } = files[project][`/projects/${project}/words/pictures`];
    for (const { task_id } of pictures) {
      const found = {};
      for (const words of rounds) {
        const body = { model_connection_id: model.id, words };
        const answer = await post(`/tasks/${task_id}/words`, body);
        for (const [n, word] of words.entries())
          found[word.toLowerCase()] ??= {
            found: answer.found.filter((f) => f.n === n).map(({ n, ...rest }) => rest),
            isUnknown: answer.unknown.includes(n),
          };
      }
      keep(`tasks-${task_id.at(-1)}`, `words ${task_id}`, found);
    }
  }

  // --- Every object that a model found and nobody has checked, with small pictures of it ---

  for (const project of known.project_id) {
    const { classes } = files[project][`/projects/${project}/objects`];
    const left = classes.filter((c) => c.left);
    const objects = left.map(async ({ class_id }) => {
      const body = { class_id, limit: 500, side: 480 };
      return [class_id, await post(`/projects/${project}/objects/next`, body)];
    });
    keep(project, "objects", Object.fromEntries(await Promise.all(objects)));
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

  // Nothing about the computer that was asked.
  files.start["/auth/status"].public_url = "https://annotate.example.com";
  Object.assign(files.start[`/orgs/${org}/storage/room`], { free: null, total: null });

  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(join(OUT, "files"), { recursive: true });
  keep("start", "talks", waitingTalks());
  const recorded_at = new Date().toISOString();
  const media = new Map();
  const local = (address) => {
    const path = new URL(address, base).pathname;
    if (path.endsWith("/tiles")) {
      const name = `part-${createHash("sha256").update(address).digest("hex").slice(0, 16)}.jpg`;
      media.set(address, { address, name });
      return `recording/files/${name}`;
    }
    if (!media.has(path)) {
      const name = decodeURIComponent(path.split("/").at(-1));
      const key = path.split("/").at(-2).slice(0, 12);
      media.set(path, { address, name: `${key}-${name.replace(/[^\w.-]/g, "_")}` });
    }
    return `recording/files/${media.get(path).name}`;
  };
  // Pictures in instructions stand in the middle of a text.
  const FILES =
    /(?<=")\/files\/[^"]+|(?<=")\/api\/v1\/tiles\?[^"]+|\/api\/v1\/projects\/[^"\s)]+\/pictures\/[\w.]+/g;
  // Projects and datasets keep their addresses with every recording, for links that people share.
  const lasting = new Map([
    ...listOf(projects).map((p) => [p.id, idFrom(`project ${p.name}`)]),
    ...listOf(datasets).map((d) => [d.id, idFrom(`dataset ${d.name}`)]),
  ]);
  const IDS = new RegExp([...lasting.keys()].join("|"), "g");
  let size = 0;
  for (const [name, answers] of Object.entries(files)) {
    const text = JSON.stringify({ recorded_at, ...answers })
      .replace(FILES, local)
      .replace(IDS, (id) => lasting.get(id));
    size += text.length;
    writeFileSync(join(OUT, `${lasting.get(name) ?? name}.json`), text);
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

/** An id that is always the same for a name. */
function idFrom(name) {
  const hash = createHash("sha256").update(name).digest("hex");
  return hash.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, "$1-$2-$3-$4-$5");
}

/** What the classes and answers of a label schema are called. */
function namesIn({ classes = [], questions = [] }) {
  const all = [...classes, ...questions.flatMap((q) => q.options ?? [])];
  return all.map((one) => one.name.toLowerCase());
}

function idsIn({ classes = [], questions = [] }) {
  return [...classes, ...questions].map((one) => one.id);
}
