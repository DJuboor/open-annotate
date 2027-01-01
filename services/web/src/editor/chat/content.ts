/** What a chat item holds, cut into the parts that people read and judge one after the other. */
import type { Question } from "../types";

export interface ToolCall {
  id?: string | null;
  function?: { name?: string; arguments?: unknown };
}
export type Piece = Record<string, unknown> & { type?: string };
export interface Message {
  role: "system" | "developer" | "user" | "assistant" | "tool";
  content?: string | Piece[] | null;
  tool_calls?: ToolCall[] | null;
  tool_call_id?: string | null;
  name?: string | null;
}
export interface Response {
  id: string;
  content?: string | Piece[] | null;
  messages?: Message[] | null;
}
export interface Source {
  title?: string | null;
  text: string;
  url?: string | null;
}
/** Something that the responses to this item are judged by. */
export interface Criterion {
  id: string;
  criterion: string;
  description?: string | null;
  /** What a response gets for meeting it. Below zero, it loses them. */
  points: number;
  tags: string[];
}
export interface ChatContent {
  /** What to talk about with a model. An empty one leaves it to the person. */
  topic: string | null;
  messages: Message[];
  responses: Response[];
  context: Source[];
  reference: string | null;
  rubric: Criterion[];
}

export function readContent(raw: Record<string, unknown> | null): ChatContent {
  const { topic, messages, responses, context, reference, rubric } = (raw ??
    {}) as Partial<ChatContent>;
  return {
    topic: topic ?? null,
    messages: messages ?? [],
    responses: responses ?? [],
    context: context ?? [],
    reference: reference || null,
    // A criterion may be only its words.
    rubric: (rubric ?? []).map((c) => ({ ...c, points: c.points ?? 1, tags: c.tags ?? [] })),
  };
}

/** What to talk about, when nobody has said anything yet. Null when there is something to read. */
export const openTopicOf = ({ topic, messages, responses }: ChatContent): string | null =>
  messages.length || responses.length ? null : topic?.trim() || "A free conversation";

/**
 * The text of a message that offsets of spans count in, as the exporters read it (plain_text in
 * formats/language.py). null when it holds images or other parts, where words cannot be marked.
 */
export function plainText(content: Message["content"]): string | null {
  if (!content || typeof content === "string") return content || "";
  const texts = content.map((p) => p.text);
  return texts.every((t) => typeof t === "string") ? texts.join("\n") : null;
}

/** The text that a target such as "messages/2" names. */
export function textAt(content: ChatContent, target: string): string {
  const [list, at = ""] = target.split("/");
  if (list === "messages") return plainText(content.messages[Number(at)]?.content) ?? "";
  if (list === "context") return content.context[Number(at)]?.text ?? "";
  return plainText(content.responses.find((r) => r.id === at)?.content) ?? "";
}

/** The address of a video among the pieces of a message, or nothing. */
export function videoIn(piece: Piece): string | undefined {
  const video = piece.video_url as { url?: string } | string | undefined;
  return typeof video === "object" ? video.url : video;
}

/** The videos of the responses in the same order, when every response is one. */
export function clipsIn(order: Response[]): Clip[] | null {
  const clips = order.flatMap(({ id, content }) => {
    const url = Array.isArray(content) && content.length === 1 ? videoIn(content[0]!) : undefined;
    return url ? [{ id, url }] : [];
  });
  return clips.length > 0 && clips.length === order.length ? clips : null;
}
export interface Clip {
  /** The id of the response. */
  id: string;
  url: string;
}

/** Everything a message says in words, for first lines and sizes. */
export function wordsOf(message: Message): string {
  const { content } = message;
  if (!content || typeof content === "string") return content || "";
  return content.map((p) => (typeof p.text === "string" ? p.text : "")).join("\n");
}

const ROLES: Record<Message["role"], string> = {
  system: "System prompt",
  developer: "Developer instructions",
  user: "User",
  assistant: "Assistant",
  tool: "Tool result",
};
/** Who speaks: the name of an agent, a person or a tool, or else the role. */
export const speakerOf = (message: Message): string => message.name || ROLES[message.role];

/** Everybody with a name, in the order they first speak. Empty when nobody has one. */
export function namesIn(messages: Message[]): string[] {
  return [...new Set(messages.flatMap((m) => (m.name && m.role !== "tool" ? [m.name] : [])))];
}

/** A message and the results of the tools it called, which nobody can judge apart. */
export interface Step {
  /** The place of the message in the item, as in "messages/4". */
  index: number;
  message: Message;
  results: { index: number; message: Message }[];
}

export function stepsOf(messages: Message[]): Step[] {
  const steps: Step[] = [];
  messages.forEach((message, index) => {
    const last = steps.at(-1);
    if (message.role === "tool" && last?.message.tool_calls?.length) {
      last.results.push({ index, message });
    } else steps.push({ index, message, results: [] });
  });
  return steps;
}

/** About how many characters a step has, with what the tools gave back. */
export const sizeOf = ({ message, results }: Step): number =>
  wordsOf(message).length +
  JSON.stringify(message.tool_calls ?? "").length +
  results.reduce((sum, r) => sum + wordsOf(r.message).length, 0);

const LONG = 12; // steps
const LINES = 600; // characters of a step, at most, that still belongs to a text to read on

/**
 * Whether a list of all steps helps to find the way. Many short ones, such as the lines of a
 * proof, are one text that people read on, and a list would only repeat it.
 */
export function needsList({ messages }: ChatContent): boolean {
  if (stepsOf(messages).length <= LONG) return false;
  const size = messages.reduce((sum, m) => sum + wordsOf(m).length, 0);
  const usesTools = messages.some((m) => m.role === "tool" || m.tool_calls?.length);
  return usesTools || size > messages.length * LINES || messages.some((m) => m.name);
}

/** Results by the call they answer. Without ids they answer the calls in order. */
export function resultOf(step: Step, call: number): Step["results"][number] | undefined {
  const id = step.message.tool_calls?.[call]?.id;
  const found = id ? step.results.find((r) => r.message.tool_call_id === id) : undefined;
  return found ?? (step.results[call]?.message.tool_call_id ? undefined : step.results[call]);
}

/**
 * Puts responses in the order that the server chose for this task. It is random, so that over
 * many tasks no response gains from standing first, and the same for everybody on the task.
 */
export function asShown<T extends { id: string }>(responses: T[], ids: string[]): T[] {
  return [...responses].sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
}

export const letter = (index: number): string => String.fromCharCode(65 + index);

const SHORT = 300; // characters of a reference that fits on a line or two
/** A reference that needs no place of its own, such as the result of a calculation. */
export const isShort = ({ context, reference }: ChatContent): boolean =>
  !context.length && !!reference && reference.length <= SHORT;

/** How many texts there are to read beside the conversation. */
export const documentsIn = (content: ChatContent): number =>
  content.context.length +
  (content.reference && !isShort(content) ? 1 : 0) +
  (content.rubric.length ? 1 : 0);

/** The letters of the two responses a preference compares: the first two of the item. */
export function comparedIn(content: ChatContent, order: Response[]): [string, string] | null {
  const [first, second] = content.responses.map((r) => letter(order.indexOf(r)));
  return first && second ? [first, second] : null;
}

/**
 * Preferences are stored in the order of the item. On screen the scale runs from A to B, so it
 * is turned around when the first response of the item stands second.
 */
export const turned = (value: number, compared: [string, string]): number =>
  compared[0] < compared[1] ? value : 0 - value;

/** Something with its own questions: a step, a document, a response, or the item as a whole. */
export interface Part {
  /** What answers name as their target; "item" for the whole. */
  id: string;
  name: string;
  questions: Asked[];
}
export interface Asked {
  key: string;
  question: Question;
  target?: string;
  /** What the question is about, where the item brings criteria of its own. */
  criterion?: Criterion;
}

/** Whether yes is a fault, as it is for a criterion that says "Names a wrong dose". */
export const isAgainst = ({ question, criterion }: Asked): boolean =>
  (criterion?.points ?? question.weight ?? 0) < 0;

/** "axis:communication_quality" is under "Communication quality". */
function headingOf({ tags }: Criterion): string | null {
  const tag = tags.find((t) => t.startsWith("axis:")) ?? tags[0] ?? ""; // HealthBench has others too
  const words = tag
    .slice(tag.lastIndexOf(":") + 1)
    .replaceAll("_", " ")
    .trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : null;
}

/** The criteria by their headings, in the order in which those come. Those without one are first. */
export function byHeading(rubric: Criterion[]): [heading: string | null, criteria: Criterion[]][] {
  const groups = new Map<string | null, Criterion[]>([[null, []]]);
  for (const c of rubric) {
    const heading = headingOf(c);
    groups.set(heading, [...(groups.get(heading) ?? []), c]);
  }
  return [...groups].filter(([, criteria]) => criteria.length);
}

/**
 * The questions about criteria, for each of them. The first one is asked in the words of the
 * criterion, and its own title stands once above all of them.
 */
export function askedOfCriteria(
  questions: Question[],
  rubric: Criterion[],
  part?: string,
): Asked[] {
  const asked = questions.filter((q) => q.scope === "criterion");
  return byHeading(rubric).flatMap(([group, criteria]) =>
    criteria.flatMap((criterion) =>
      asked.map((question, i): Asked => {
        const target = `${part ? `${part}/` : ""}criteria/${criterion.id}`;
        const words = i === 0 && { title: criterion.criterion, help: criterion.description };
        const weight = question.show_points ? criterion.points : null;
        return {
          key: `${question.id}@${target}`,
          question: { ...question, ...words, group, weight },
          target,
          criterion,
        };
      }),
    ),
  );
}

/**
 * The parts in the order people go through them: first everything that was said, then the
 * documents, the responses and the item as a whole, in the order the label schema asks about them.
 */
export function partsOf(content: ChatContent, order: Response[], questions: Question[]): Part[] {
  // Criteria are about the responses, or about the whole where there are none.
  const judged: Question["scope"] = order.length ? "response" : "item";
  const first = questions.find((q) => q.scope === "criterion");
  const part = (id: string, name: string, scope: Question["scope"]): Part => ({
    id,
    name,
    questions: questions.flatMap((question): Asked[] => {
      if (question === first && scope === judged)
        return askedOfCriteria(questions, content.rubric, order.length ? id : undefined);
      if ((question.scope ?? "item") !== scope) return [];
      if (scope === "item") return [{ key: question.id, question }];
      return [{ key: `${question.id}@${id}`, question, target: id }];
    }),
  });
  const whole = part("item", "Overall", "item");
  // An agent or a solution goes on by itself. In a conversation people say something in between.
  const isTalk = content.messages.filter((m) => m.role === "user").length > 1;
  const parts = {
    message: stepsOf(content.messages).map((step, i) => ({
      ...part(`messages/${step.index}`, `${isTalk ? "Message" : "Step"} ${i + 1}`, "message"),
      ...(step.message.role !== "assistant" && { questions: [] }),
    })),
    context: content.context.map((_, i) => part(`context/${i}`, `Document ${i + 1}`, "context")),
    response: order.map((r, i) => part(`responses/${r.id}`, letter(i), "response")),
    item: whole.questions.length ? [whole] : [],
  };
  const asked = questions.map((q) => (q === first ? judged : (q.scope ?? "item")));
  const scopes = new Set([...(["message"] as const), ...asked, "context", "response", "item"]);
  return [...scopes].flatMap((scope) => parts[scope as keyof typeof parts]);
}

/** Reads text as JSON when it holds an object or a list. */
export function asJson(text: unknown): object | null {
  if (typeof text === "object") return text;
  if (typeof text !== "string" || !/^\s*[[{]/.test(text)) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
