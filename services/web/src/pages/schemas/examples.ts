import type { Schemas } from "@/api/client";

const DRAWN = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800" viewBox="0 0 1200 800">
<path fill="#c9cacd" d="M0 0h1200v800H0z"/><path fill="#a3a4a9" d="M0 520h1200v280H0z"/>
<path fill="#b7b8bc" d="M420 520V170h190v350zM640 520V260h150v260zM980 520V120h220v400z"/>
<path fill="#d9dadd" d="M450 210h40v50h-40zM530 210h40v50h-40zM450 310h40v50h-40zM530 310h40v50h-40zM670 300h34v44h-34zM730 300h34v44h-34z"/>
<path fill="#77787e" d="M168 560V330h24v230z"/><circle cx="180" cy="270" r="112" fill="#8d8e94"/>
<path fill="#5c5d63" d="M330 600v-78l80-14 58-74h146l70 74 56 18v74z"/><path fill="#c9cacd" d="m440 506 42-52h58v52zM558 454h44l46 52h-90z"/>
<circle cx="426" cy="600" r="38" fill="#2f3034"/><circle cx="642" cy="600" r="38" fill="#2f3034"/>
<g fill="none" stroke="#45464b" stroke-width="26" stroke-linecap="round"><path d="M900 430v120l-34 130M900 550l34 130M840 520l60-72 60 72"/></g><circle cx="900" cy="376" r="34" fill="#45464b"/>
<path stroke="#e4e5e7" stroke-width="12" stroke-dasharray="90 60" d="M0 740h1200"/></svg>`;

/** A drawn picture to try a schema on, for organizations that have no images yet. */
export const STREET: Schemas["ItemView"] = {
  id: "street",
  key: "street",
  modality: "image",
  media_type: "image/svg+xml",
  url: `data:image/svg+xml,${encodeURIComponent(DRAWN)}`,
  content: null,
  width: 1200,
  height: 800,
  duration_ms: null,
  fps: null,
  frame_count: null,
  page_count: null,
  metadata: {},
  peaks_url: null,
  state: "ready",
  error: null,
};

/** A conversation with everything that questions can be about, except for criteria of its own. */
export const CONVERSATION: Schemas["ItemView"] = {
  ...STREET,
  id: "conversation",
  key: "conversation",
  modality: "chat",
  media_type: "application/json",
  url: null,
  width: null,
  height: null,
  content: {
    messages: [{ role: "user", content: "How long can cooked rice stay in the fridge?" }],
    context: [
      {
        title: "Keeping leftovers",
        text: "Cool cooked rice within one hour and keep it in the fridge for up to four days.",
      },
    ],
    responses: [
      {
        id: "a",
        content: "Up to four days, if you cooled it within an hour. Heat it until it steams.",
      },
      { id: "b", content: "Rice keeps for about two weeks in the fridge. Smell it to be sure." },
    ],
  },
};

/** The same conversation with criteria, to try out questions about each of them. */
export const JUDGED: Schemas["ItemView"] = {
  ...CONVERSATION,
  content: {
    ...CONVERSATION.content,
    rubric: [
      { id: "1", criterion: "Says that it keeps for three to four days", points: 5, tags: [] },
      { id: "2", criterion: "Says to cool it within one or two hours", points: 3, tags: [] },
      { id: "3", criterion: "Says that smelling it is enough", points: -4, tags: [] },
    ],
  },
};
