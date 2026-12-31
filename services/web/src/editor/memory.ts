/**
 * A server in memory that answers the requests editors make, with the versions, conflicts and
 * refused labels of the real one. The public demo runs on it, and so do the tests of the session.
 */
import type { Permission, Schemas } from "@/api/client";
import { isTrack, type Keyframe, type Label, type Workspace } from "./types";

type Project = Schemas["ProjectDetail"];
type Comment = Schemas["CommentOut"];

/** One task: what people see when they open it, and its labels. */
export class MemoryTask {
  readonly labels = new Map<string, Label>();
  version = 0;
  submitted = false;

  constructor(readonly start: Workspace) {
    this.reset();
  }

  /** Forgets what people did with it. */
  reset(): void {
    this.labels.clear();
    for (const label of this.start.annotations) this.labels.set(label.id, label as Label);
    this.version = this.start.work?.version ?? 0;
    this.submitted = false;
  }

  workspace(): Workspace {
    const { start, labels, submitted, version } = this;
    return {
      ...start,
      task: { ...start.task, state: submitted ? "done" : start.task.state },
      work: start.work && { ...start.work, version, state: submitted ? "submitted" : "active" },
      annotations: [...labels.values()] as unknown as Workspace["annotations"],
    };
  }
}

interface SaveBody {
  base_version: number;
  upserts: Label[];
  tracks?: Schemas["TrackChange"][];
  deletes: string[];
}

const PERMISSIONS: Permission[] = ["member", "data.read", "task.annotate"];
const PERSON = { id: "00000000-0000-7000-8000-000000000001", name: "You", email: "" };

const refuse = (status: number, code: string, message: string): Response =>
  Response.json({ code, message, fields: [] }, { status });

export class MemoryServer {
  readonly projects = new Map<string, Project>();
  readonly tasks = new Map<string, MemoryTask>();
  readonly requests: string[] = [];
  online = true;
  /** Models that run in the browser. Looking for them waits for the promise. */
  models: Promise<Schemas["BrowserModel"][]> = Promise.resolve([]);
  /** Runs before a save is answered, to change something while it is on its way. */
  during: (() => void) | null = null;

  add(project: Project, workspace: Workspace): MemoryTask {
    const task = new MemoryTask(workspace);
    this.projects.set(project.id, project);
    this.tasks.set(workspace.task.id, task);
    return task;
  }

  answer = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname.replace(/^.*\/api\/v1/, "");
    this.requests.push(`${request.method} ${path}`);
    if (!this.online) throw new TypeError("Failed to fetch");
    const [, area, id = "", action = ""] = path.split("/");
    const body = request.method === "GET" ? null : await request.json().catch(() => null);
    if (area === "me") return Response.json(this.me());
    if (area === "browser-models") return Response.json(await this.models);
    if (area === "orgs") return Response.json([]); // no model is connected
    if (area === "comments") return this.comment(request.method, id, body);
    if (area === "projects") {
      const project = this.projects.get(id);
      if (!project) return refuse(404, "not_found", "This project does not exist");
      return Response.json(project);
    }
    const task = area === "tasks" ? this.tasks.get(id) : undefined;
    if (!task) return refuse(404, "not_found", "This does not exist here");
    return this.work(task, action, body);
  };

  private work(task: MemoryTask, action: string, body: unknown): Response {
    if (task.submitted && ["claim", "annotations", "submit", "accept"].includes(action))
      return refuse(409, "already_submitted", "You already submitted this task");
    switch (action) {
      case "":
      case "claim":
        return Response.json(task.workspace());
      case "annotations":
      case "submit":
      case "accept":
        return this.save(task, action, body as SaveBody);
      case "skip":
        task.submitted = true;
        return Response.json({ state: "skipped", problems: [] });
      case "take-back":
        task.submitted = false;
        task.version += 1;
        return Response.json(task.workspace());
      case "release":
        return new Response(null, { status: 204 });
      case "comments": {
        const { body: text, anchor = null } = body as Schemas["CommentIn"];
        const comment: Comment = {
          id: crypto.randomUUID(),
          author: { ...PERSON },
          body: text,
          anchor,
          resolved_at: null,
          created_at: new Date().toISOString(),
        };
        task.start.comments.push(comment);
        return Response.json(comment, { status: 201 });
      }
      default:
        return refuse(404, "not_found", "This does not exist here");
    }
  }

  private save(task: MemoryTask, action: string, body: SaveBody): Response {
    const act = this.during;
    this.during = null;
    act?.();
    if (body.base_version !== task.version)
      return refuse(409, "version_conflict", "Changed elsewhere");
    const { classes, questions, relations } = task.start.label_schema;
    const known = new Set(
      [classes, questions, relations].flatMap((l) => l?.map((c) => c.id) ?? []),
    );
    const bad = body.upserts.find((l) => !known.has(l.class_id));
    if (bad) return refuse(422, "bad_label", `Label ${bad.id}: no class '${bad.class_id}'`);
    for (const label of body.upserts) task.labels.set(label.id, { ...label });
    for (const { id, keyframes, gone, end_frame, attributes = {} } of body.tracks ?? []) {
      const label = task.labels.get(id);
      if (!label || !isTrack(label.data))
        return refuse(422, "bad_label", `Label ${id}: it is not a track that was saved`);
      const frames = new Map(label.data.keyframes.map((k) => [k.frame, k]));
      for (const frame of gone ?? []) frames.delete(frame);
      for (const k of (keyframes ?? []) as unknown as Keyframe[]) frames.set(k.frame, k);
      const data = { keyframes: [...frames.values()].sort((a, b) => a.frame - b.frame), end_frame };
      task.labels.set(id, { ...label, data, attributes } as Label);
    }
    for (const id of body.deletes) task.labels.delete(id);
    if (body.upserts.length || body.deletes.length || body.tracks?.length) task.version += 1;
    if (action === "annotations")
      return Response.json({ version: task.version, annotation_count: task.labels.size });
    task.submitted = true;
    return Response.json({ state: "done", problems: [], version: task.version });
  }

  private comment(method: string, id: string, body: unknown): Response {
    for (const { start } of this.tasks.values()) {
      const at = start.comments.findIndex((c) => c.id === id);
      const comment = start.comments[at];
      if (!comment) continue;
      if (method === "DELETE") {
        start.comments.splice(at, 1);
        return new Response(null, { status: 204 });
      }
      const { body: text, resolved } = body as Schemas["CommentPatch"];
      if (text != null) comment.body = text;
      if (resolved != null) comment.resolved_at = resolved ? new Date().toISOString() : null;
      return Response.json(comment);
    }
    return refuse(404, "not_found", "This comment does not exist");
  }

  private me(): Schemas["Me"] {
    const org = [...this.projects.values()][0]?.org_id ?? PERSON.id;
    const role = { role: "annotator", role_name: "Annotator", permissions: PERMISSIONS };
    return {
      ...PERSON,
      has_password: false,
      mfa_enabled: false,
      recovery_codes_left: 0,
      utc_offset: -new Date().getTimezoneOffset(),
      organizations: [{ id: org, name: "Demo", slug: "demo", two_step_required: false, ...role }],
    };
  }
}
