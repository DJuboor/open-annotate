/**
 * The models people connect most, so that only a key is missing. Within a group they are in the
 * order of the alphabet, because which one is best for somebody's data is for them to measure.
 * Prices are those the companies published on READ_ON. No other place in the app knows a price.
 */
import type { Schemas } from "@/api/client";

type ModelKind = Schemas["ModelIn"]["kind"];

export const READ_ON = "2026-12-26";

export interface Preset {
  id: string;
  title: string;
  /** One line that helps to choose. */
  about: string;
  kind: ModelKind;
  name: string;
  /** Empty when only the person who connects it knows. */
  url: string;
  /** The address when both run in Docker Compose. */
  inCompose?: string;
  model: string;
  /** Where to make a key. null when it works without one. */
  keyPage: string | null;
  /** US dollars for a million tokens it reads, when reading is all it charges for. */
  price: number | null;
  /** It runs where the person who connects it decides. */
  isOwn?: boolean;
}

export const GROUPS: { title: string; about: string; presets: Preset[] }[] = [
  {
    title: "Answer questions, and say how sure they are",
    about:
      "Decision models weigh the answers to yes or no, choice and rating questions. Fast and cheap, and the only ones that may finish items by themselves once you have measured them.",
    presets: [
      {
        id: "fastino",
        title: "Fastino GLiDE",
        about: "Texts, chats and pictures",
        kind: "decision",
        name: "GLiDE",
        url: "https://api.fastino.ai/v1/systemone",
        model: "fastino/GLiDE",
        keyPage: "https://agent.fastino.ai/api-keys",
        price: 0.04,
      },
      {
        id: "gemini",
        title: "Google Gemini Decision 2",
        about: "Texts, chats and pictures",
        kind: "decision",
        name: "Gemini Decision 2",
        url: "https://generativelanguage.googleapis.com/v1beta/decisions",
        model: "gemini-decision-2",
        keyPage: "https://aistudio.google.com/apikey",
        price: 0.1,
      },
      {
        id: "openai-decisions",
        title: "OpenAI Decisions",
        about: "Texts, chats and pictures",
        kind: "decision",
        name: "GPT-6 Luna decisions",
        url: "https://api.openai.com/v1/decisions",
        model: "gpt-6-luna",
        keyPage: "https://platform.openai.com/api-keys",
        price: 0.1,
      },
      {
        id: "openrouter-decisions",
        title: "OpenRouter",
        about: "Decision models of several companies with one key. The price depends on the model",
        kind: "decision",
        name: "Clef Flash",
        url: "https://openrouter.ai/api/v1/decisions",
        model: "cloudflare/clef-flash",
        keyPage: "https://openrouter.ai/settings/keys",
        price: null,
      },
      {
        id: "typesafe",
        title: "TypeSafe Jev",
        about: "Texts, chats and pictures",
        kind: "decision",
        name: "Jev",
        url: "https://api.typesafe.ai/v1/systemone",
        model: "jev-1.16.0",
        keyPage: "https://console.typesafe.ai/keys",
        price: 0.042,
      },
      {
        id: "own-decisions",
        title: "Clef or Kev on your own machine",
        about: "Open models (Apache 2.0). Nothing leaves your network",
        kind: "decision",
        name: "Clef",
        url: "",
        model: "clef",
        keyPage: null,
        price: null,
        isOwn: true,
      },
    ],
  },
  {
    title: "Answer any question, and mark words or boxes",
    about:
      "Language and vision models with the OpenAI chat API. They also write text and numbers, and mark words in texts and boxes in pictures. Slower and dearer.",
    presets: [
      {
        id: "ollama",
        title: "Ollama",
        about: "On your own machine",
        kind: "openai",
        name: "Ollama",
        url: "http://localhost:11434/v1",
        model: "qwen3-vl:8b",
        keyPage: null,
        price: null,
        isOwn: true,
      },
      {
        id: "openai",
        title: "OpenAI",
        about: "Texts, chats and pictures",
        kind: "openai",
        name: "GPT-6 Luna",
        url: "https://api.openai.com/v1",
        model: "gpt-6-luna",
        keyPage: "https://platform.openai.com/api-keys",
        price: null,
      },
      {
        id: "openrouter",
        title: "OpenRouter",
        about: "Models of many companies with one key",
        kind: "openai",
        name: "OpenRouter",
        url: "https://openrouter.ai/api/v1",
        model: "",
        keyPage: "https://openrouter.ai/settings/keys",
        price: null,
      },
      {
        id: "vllm",
        title: "vLLM",
        about: "On your own machine",
        kind: "openai",
        name: "vLLM",
        url: "http://localhost:8000/v1",
        model: "",
        keyPage: null,
        price: null,
        isOwn: true,
      },
      {
        id: "chat-api",
        title: "Another service",
        about: "Anything else with the OpenAI chat API",
        kind: "openai",
        name: "",
        url: "",
        model: "",
        keyPage: null,
        price: null,
      },
    ],
  },
  {
    title: "Outline and find objects, write down speech, read text",
    about: "Models for pictures, video, audio and documents, on a server of yours.",
    presets: [
      {
        id: "model-server",
        title: "OpenAnnotate model server",
        about: "Comes with OpenAnnotate. Needs a graphics card to be fast",
        kind: "http",
        name: "Model server",
        url: "http://localhost:8090",
        inCompose: "http://models:8090",
        model: "",
        keyPage: null,
        price: null,
        isOwn: true,
      },
      {
        id: "own-server",
        title: "A model of your own",
        about: "Any server that speaks the OpenAnnotate model protocol",
        kind: "http",
        name: "",
        url: "",
        model: "",
        keyPage: null,
        price: null,
        isOwn: true,
      },
    ],
  },
];

export const PRESETS = GROUPS.flatMap((g) => g.presets);

export function hostOf(url: string): string {
  return URL.canParse(url) ? new URL(url).hostname : url;
}

/** The preset a connection was made from, as far as its address tells. */
export function presetOf(connection: { kind: string; url: string }): Preset | undefined {
  return PRESETS.find(
    (p) => p.keyPage && p.kind === connection.kind && hostOf(p.url) === hostOf(connection.url),
  );
}

/** 0.1 → $0.10, 0.042 → $0.042 */
export const rate = (price: number): string =>
  `$${price.toFixed(Math.round(price * 1000) % 10 ? 3 : 2)}`;
