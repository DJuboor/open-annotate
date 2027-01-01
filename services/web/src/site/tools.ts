/**
 * What eight tools for labeling offer. The others were read on their own pages on the days below, and
 * each fact links to the page that says so. A row that is missing for a tool is one that we found
 * nothing about. Be fair: when something is there in any form, say in which.
 */
export const READ_ON = "December 27 to 29, 2026";

export const PARTS = [
  {
    title: "What you can label",
    rows: [
      { id: "images", name: "Images" },
      { id: "large", name: "Very large images" },
      { id: "video", name: "Video, with tracks" },
      { id: "text", name: "Text" },
      { id: "chats", name: "Chats and answers of models" },
      { id: "talks", name: "Live conversations with your models" },
      { id: "agents", name: "Agent runs, step by step" },
      { id: "audio", name: "Audio" },
      { id: "documents", name: "Pages of documents" },
      { id: "clouds", name: "Point clouds" },
      { id: "medical", name: "DICOM and NIfTI" },
      { id: "series", name: "Time series" },
    ],
  },
  {
    title: "Models that do part of it",
    rows: [
      { id: "click", name: "A click outlines an object" },
      { id: "rest", name: "All objects of a kind at once" },
      { id: "learns", name: "It learns while you label" },
      { id: "trains", name: "Trains a model on your labels" },
      { id: "takes", name: "You can take that model with you" },
      { id: "own", name: "Suggestions from your own model" },
    ],
  },
  {
    title: "Quality",
    rows: [
      { id: "agreement", name: "Several people per item, and how much they agree" },
      { id: "review", name: "A reviewer accepts or sends back" },
      { id: "gold", name: "Hidden tasks with known answers" },
      { id: "map", name: "A map of the whole dataset" },
      { id: "search", name: "Search by describing it" },
    ],
  },
  {
    title: "For a company",
    rows: [
      { id: "signOn", name: "Single sign-on" },
      { id: "audit", name: "Audit log" },
      { id: "servers", name: "Runs on your own servers" },
      { id: "offline", name: "Runs without internet access" },
      { id: "source", name: "Open source" },
    ],
  },
  {
    title: "Services",
    rows: [
      { id: "hosted", name: "Hosted for you" },
      { id: "people", name: "People who label, for hire" },
    ],
  },
] as const;
type Row = (typeof PARTS)[number]["rows"][number]["id"];

export interface Fact {
  /** Whether it is in the edition whose price is shown. "extra": only in one that costs more. */
  is: "yes" | "partly" | "extra" | "no";
  words: string;
  link?: string;
}
export interface Tool {
  name: string;
  /** What ten people who label cost for a year, by published prices. */
  price: { text: string; note: string; link?: string };
  has: Partial<Record<Row, Fact>>;
}

const yes = (words: string, link?: string): Fact => ({ is: "yes", words, link });
const partly = (words: string, link?: string): Fact => ({ is: "partly", words, link });
const extra = (words: string, link: string): Fact => ({ is: "extra", words, link });
const no = (words: string, link?: string): Fact => ({ is: "no", words, link });

export const OURS: Tool = {
  name: "OpenAnnotate",
  price: { text: "$0", note: "The only edition", link: "#cost" },
  has: {
    images: yes("Boxes, outlines, masks, points and skeletons"),
    large: yes("Satellite pictures and microscope slides, moved like a map"),
    video: yes("Tracks exact to the frame, and a model that follows objects"),
    text: yes("Spans that overlap, relations, classes and questions"),
    chats: yes("Compare, rank and rate answers, or grade them by a rubric"),
    talks: yes("Up to four answer at once, and people choose how it goes on"),
    agents: yes("Judge each step and each tool call"),
    audio: yes("Speakers, the time of each word, and animal calls as boxes"),
    documents: yes("Pages and scans with their text, and tables cell by cell"),
    clouds: yes("One click fits a box, and it follows a whole drive"),
    medical: yes("Up to four scans side by side, and masks exact to the voxel"),
    series: yes("ECGs, nights of sleep and robots, with the filters you use"),
    click: yes("In the browser, without a graphics card"),
    rest: yes("From one example or by its name, also in the browser"),
    learns: yes("From 50 answers on, without a key or a graphics card"),
    trains: yes("One click makes a detector from boxes and outlines"),
    takes: yes("An ONNX file, and a program that runs it"),
    own: yes("Any Python function, or an address"),
    agreement: yes("For each class and each person, with what differs side by side"),
    review: yes("Accept, correct or send back, with a comment"),
    gold: yes("Mixed in with the others"),
    map: yes("A million items, and whole groups settled at once"),
    search: yes("In words, or by an example"),
    signOn: yes("SAML and OpenID Connect"),
    audit: yes("Who did what, and when"),
    servers: yes("One container and Postgres"),
    offline: yes("Nothing loads from another host"),
    source: yes("Apache 2.0, all of it"),
    hosted: no("You run it yourself"),
    people: no("You bring your own people"),
  },
};

const LS_DOCS = "https://labelstud.io/guide/label_studio_compare";
const LS_TEMPLATES = "https://labelstud.io/templates/index.html";
const LS_MODELS = "https://labelstud.io/guide/ml";
const LS_INSTALL = "https://labelstud.io/guide/install";
const CVAT_README = "https://github.com/cvat-ai/cvat#readme";
const CVAT_ENTERPRISE = "https://www.cvat.ai/pricing/enterprise";
const ENCORD_EDITOR =
  "https://docs.encord.com/platform-documentation/Annotate/annotate-label-editor";
const ENCORD_MODELS = "https://docs.encord.com/platform-documentation/Annotate/automated-labeling";
const ENCORD_SECURITY =
  "https://docs.encord.com/solutions-documentation/enterprise-ai/security-and-compliance";
const ENCORD_PRICES = "https://encord.com/pricing/";
const ROBOFLOW_DOCS = "https://docs.roboflow.com/datasets/annotate/annotate";
const ROBOFLOW_KINDS = "https://roboflow.com/comparison/label-studio";
const ROBOFLOW_QUESTIONS = "https://roboflow.com/common-computer-vision-questions";
const PRODIGY_RECIPES = "https://prodi.gy/docs/recipes";
const PRODIGY_PLUGINS = "https://prodi.gy/docs/plugins";
const PRODIGY_INTERFACES = "https://prodi.gy/docs/api-interfaces";
const ARGILLA_DATASETS = "https://docs.argilla.io/latest/how_to_guides/dataset/";
const ARGILLA_FAQ = "https://docs.argilla.io/latest/getting_started/faq/";
const DOCCANO_KINDS = "https://github.com/doccano/doccano/blob/master/backend/projects/models.py";
const DOCCANO_README = "https://github.com/doccano/doccano#readme";

export const OTHERS: Tool[] = [
  {
    name: "Label Studio",
    price: {
      text: "$0",
      note: "Community. Hosted: $6,480",
      link: "https://humansignal.com/platform/starter-cloud/",
    },
    has: {
      images: yes("Boxes, polygons and masks", LS_TEMPLATES),
      large: no(
        "Cut into tiles by another program first",
        "https://labelstud.io/learningcenter/how-to-build-a-labeling-tool-for-pathology-whole-slide-image-annotation",
      ),
      video: yes("Boxes, with keyframes", "https://labelstud.io/templates/video_object_detector"),
      text: yes("Spans, classes and relations", LS_TEMPLATES),
      chats: yes(
        "Compares answers and rates turns. The Chat tag costs extra",
        "https://labelstud.io/templates/llm_side_by_side",
      ),
      talks: extra(
        "In Enterprise, with one model at a time",
        "https://labelstud.io/templates/chat_llm_eval",
      ),
      agents: extra(
        "In Starter Cloud and Enterprise",
        "https://labelstud.io/templates/interfaces-agent-eval",
      ),
      audio: yes("Regions on a waveform", "https://labelstud.io/tags/audio"),
      documents: partly(
        "Whole files. Regions on a page need pictures of it, or a paid edition",
        "https://labelstud.io/tags/pdf",
      ),
      clouds: extra(
        "In Starter Cloud and Enterprise",
        "https://labelstud.io/templates/interfaces-lidar",
      ),
      medical: extra(
        "DICOM, in Starter Cloud and Enterprise",
        "https://humansignal.com/use-cases/",
      ),
      series: yes("Regions on measurements", "https://labelstud.io/tags/timeseries"),
      click: yes(
        "With a server for SAM that you add",
        "https://labelstud.io/tutorials/segment_anything_model",
      ),
      rest: yes(
        "By a word, with a server that you add",
        "https://labelstud.io/tutorials/grounding_sam",
      ),
      learns: partly(
        "With a server of your own. The loop by itself is in Enterprise",
        "https://docs.humansignal.com/guide/active_learning",
      ),
      trains: partly("In a server of your own", LS_MODELS),
      takes: partly("It is in a server of your own", LS_MODELS),
      own: yes("Behind a small web server", LS_MODELS),
      agreement: partly(
        "Several people can label an item. Setting how many, and measuring agreement, costs extra",
        LS_DOCS,
      ),
      review: extra("In Starter Cloud and Enterprise", LS_DOCS),
      gold: extra("In Enterprise", "https://docs.humansignal.com/guide/project_settings_lse"),
      search: extra(
        "In Enterprise, with a server that you add",
        "https://labelstud.io/label-studio-vs-encord/",
      ),
      signOn: extra("In Enterprise", LS_DOCS),
      audit: extra("In Enterprise", LS_DOCS),
      servers: yes("Community and Enterprise", LS_INSTALL),
      offline: yes("From a Docker image that you carry over", LS_INSTALL),
      source: yes(
        "Apache 2.0, the Community edition",
        "https://github.com/HumanSignal/label-studio",
      ),
      hosted: extra("Starter Cloud and Enterprise", "https://humansignal.com/pricing/"),
      people: extra(
        "A service of its own, price on request",
        "https://humansignal.com/human-data-services/",
      ),
    },
  },
  {
    name: "CVAT",
    price: {
      text: "$0",
      note: "Community. Hosted: $2,760",
      link: "https://www.cvat.ai/pricing/cvat-online",
    },
    has: {
      images: yes("Boxes, polygons, masks and skeletons", CVAT_README),
      large: no("An open request", "https://github.com/cvat-ai/cvat/issues/531"),
      video: yes(
        "Tracks with keyframes",
        "https://docs.cvat.ai/docs/annotation/manual-annotation/modes/track-mode-basics/",
      ),
      text: no("Images, video, audio and point clouds", CVAT_README),
      chats: no("Images, video, audio and point clouds", CVAT_README),
      talks: no("Images, video, audio and point clouds", CVAT_README),
      agents: no("Images, video, audio and point clouds", CVAT_README),
      audio: yes("Intervals with text", "https://docs.cvat.ai/docs/getting_started/overview/"),
      documents: partly(
        "PDF files become pictures",
        "https://www.cvat.ai/resources/blog/cvat-vs-azure-machine-learning-data-labeling",
      ),
      clouds: yes("Cuboids", CVAT_README),
      medical: partly(
        "A script makes ordinary pictures of DICOM files first",
        "https://github.com/cvat-ai/cvat/tree/develop/utils/dicom_converter",
      ),
      series: no("Images, video, audio and point clouds", CVAT_README),
      click: yes("With SAM on a server that you add. SAM 2 and 3 cost extra", CVAT_README),
      rest: extra(
        "With SAM 3, by a word or an example",
        "https://www.cvat.ai/resources/changelog/sam3-text-prompts",
      ),
      own: yes(
        "As a function on a server that you add",
        "https://docs.cvat.ai/docs/guides/serverless-tutorial/",
      ),
      agreement: partly("From scripts. On the pages it costs extra", CVAT_README),
      review: yes(
        "Issues, corrections and reopening",
        "https://docs.cvat.ai/docs/qa-analytics/manual-qa/",
      ),
      gold: partly("From scripts. Full reports cost extra", CVAT_README),
      signOn: extra("Online Team paid yearly, and Enterprise", CVAT_ENTERPRISE),
      audit: partly("Events in Grafana. Audit logs cost extra", CVAT_README),
      servers: yes("Community and Enterprise", CVAT_README),
      offline: partly(
        "It runs from Docker images, but its pages describe this for Enterprise only",
        "https://www.cvat.ai/enterprise",
      ),
      source: yes("MIT, the Community edition", CVAT_README),
      hosted: yes(
        "One project and three tasks for free, more costs extra",
        "https://www.cvat.ai/pricing/cvat-online",
      ),
      people: extra("Projects from $5,000", "https://www.cvat.ai/annotation-services"),
    },
  },
  {
    name: "Encord",
    price: { text: "On request", note: "No published price", link: ENCORD_PRICES },
    has: {
      images: yes("Boxes, polygons and masks", `${ENCORD_MODELS}/annotate-sam`),
      large: partly(
        "Cut first. Its guide advises 2,500 pixels a side",
        "https://docs.encord.com/platform-documentation/Other/geospatial-guidelines",
      ),
      video: yes("Tracks, and SAM follows objects", `${ENCORD_MODELS}/annotate-sam`),
      text: yes("Regions, relations and classes", `${ENCORD_EDITOR}/annotate-text-html`),
      chats: yes("Comparisons and rubrics", "https://encord.com/generative-ai/"),
      agents: partly(
        "A use that they name. We found no editor for single steps",
        "https://docs.encord.com/solutions-documentation/gen-ai/overview",
      ),
      audio: yes("Regions on a waveform", `${ENCORD_EDITOR}/annotate-audio`),
      documents: yes("Boxes, outlines and text on pages", `${ENCORD_EDITOR}/annotate-documents`),
      clouds: extra("An add-on", ENCORD_PRICES),
      medical: extra("An add-on, with three planes", ENCORD_PRICES),
      series: yes("Time ranges on charts", `${ENCORD_EDITOR}/annotate-time-series`),
      click: yes("With SAM", `${ENCORD_MODELS}/annotate-sam`),
      rest: yes(
        "With SAM 3, by a word or a label",
        "https://docs.encord.com/release-notes/releasenotes-2026",
      ),
      trains: partly(
        "In the reference of their SDK. We found no guide",
        "https://docs.encord.com/sdk-documentation/sdk-references/ml_models_client",
      ),
      takes: partly(
        "In the reference of their SDK. We found no guide",
        "https://docs.encord.com/sdk-documentation/sdk-references/ml_models_client",
      ),
      own: yes("As a step of the workflow", `${ENCORD_MODELS}/annotate-agents-overview`),
      agreement: yes(
        "Consensus workflows, and agreement in the analytics",
        "https://docs.encord.com/release-notes/releasenotes-2026",
      ),
      review: yes(
        "Approve, edit or send back",
        "https://docs.encord.com/end-to-end/Modalities/images-videos/annotation-labelling-manual-images-videos",
      ),
      gold: yes(
        "Scored by a script that you add",
        "https://docs.encord.com/end-to-end/BenchmarkQA/automated-qa",
      ),
      map: yes(
        "Plots of embeddings",
        "https://docs.encord.com/platform-documentation/Curate/embedding-plots",
      ),
      search: yes(
        "In words",
        "https://docs.encord.com/platform-documentation/Curate/custom-embeddings",
      ),
      signOn: extra(
        "In Enterprise",
        "https://docs.encord.com/platform-documentation/Other/encord-sso",
      ),
      audit: extra("On request, in Enterprise", ENCORD_SECURITY),
      servers: extra(
        "In Enterprise",
        "https://docs.encord.com/platform-documentation/Other/deployment-options",
      ),
      offline: extra("In Enterprise", ENCORD_SECURITY),
      source: no(
        "The platform is closed. Some tools around it are open",
        "https://github.com/encord-team",
      ),
      hosted: yes("By default", ENCORD_SECURITY),
      people: extra("As a service", "https://encord.com/llms.txt"),
    },
  },
  {
    name: "Roboflow",
    price: {
      text: "$0",
      note: "Free Tier with credits. Core: from $468",
      link: "https://roboflow.com/pricing",
    },
    has: {
      images: yes("Boxes, polygons, masks and points", `${ROBOFLOW_DOCS}/annotation-tools`),
      large: partly(
        "Up to 16,384 pixels a side and 30 MB",
        "https://docs.roboflow.com/datasets/create-and-upload/adding-data",
      ),
      video: partly(
        "Frames, with labels copied from the one before",
        "https://roboflow.com/blog/video-annotation",
      ),
      text: partly(
        "Only texts about pictures",
        "https://roboflow.com/blog/data-labeling-solutions",
      ),
      chats: no("Images and video", ROBOFLOW_KINDS),
      talks: no("Images and video", ROBOFLOW_KINDS),
      agents: no("Images and video", ROBOFLOW_KINDS),
      audio: no("Images and video", "https://roboflow.com/blog/data-labeling-solutions"),
      documents: partly(
        "PDF files, labeled like pictures",
        "https://docs.roboflow.com/datasets/create-and-upload/adding-data",
      ),
      clouds: no("Images and video", ROBOFLOW_QUESTIONS),
      medical: no(
        "DICOM files have to be converted first",
        "https://roboflow.com/blog/azure-ml-data-labeling-retirement",
      ),
      series: no("Images and video", "https://roboflow.com/blog/data-labeling-solutions"),
      click: yes("With SAM 2 or 3", `${ROBOFLOW_DOCS}/ai-labeling/smart-select`),
      rest: yes(
        "By boxes or a description, for credits",
        `${ROBOFLOW_DOCS}/ai-labeling/box-prompting-ai-labeling`,
      ),
      learns: yes(
        "From boxes, for credits",
        `${ROBOFLOW_DOCS}/ai-labeling/box-prompting-ai-labeling`,
      ),
      trains: yes(
        "The free credits are enough for about 30 models",
        "https://roboflow.com/pricing",
      ),
      takes: yes(
        "The weights of most models",
        "https://docs.roboflow.com/models/model-weights/download-roboflow-model-weights",
      ),
      own: yes(
        "From weights that you upload, for credits",
        "https://docs.roboflow.com/models/model-weights/upload-custom-weights",
      ),
      agreement: no(
        "One set of labels for each picture",
        "https://roboflow.com/blog/data-labeling-quality-metrics",
      ),
      review: extra("In the Teams add-on and Enterprise", `${ROBOFLOW_DOCS}/team-collaboration`),
      map: yes(
        "Up to 200,000 pictures",
        "https://docs.roboflow.com/datasets/manage/manage-datasets/semantic-map",
      ),
      search: yes(
        "In words",
        "https://docs.roboflow.com/datasets/manage/manage-datasets/dataset-search",
      ),
      signOn: extra(
        "In the Teams add-on and Enterprise",
        "https://docs.roboflow.com/reference/changelog/changelog/july-2026",
      ),
      audit: extra(
        "Listed with Enterprise",
        "https://docs.roboflow.com/platform/enterprise-features/audit-logs-and-siem-export",
      ),
      servers: extra("In Enterprise", "https://roboflow.com/blog/roboflow-information"),
      offline: extra("In Enterprise", ROBOFLOW_QUESTIONS),
      source: partly(
        "The platform is closed, the core of its inference server is open",
        "https://roboflow.com/blog/roboflow-information",
      ),
      hosted: yes("By default", ROBOFLOW_QUESTIONS),
      people: extra("In Enterprise", `${ROBOFLOW_DOCS}/roboflow-labeling-services`),
    },
  },
  {
    name: "Prodigy",
    price: {
      text: "$2,450",
      note: "Once, for the company license",
      link: "https://prodi.gy/buy",
    },
    has: {
      images: yes("Boxes and polygons, masks with a plugin", PRODIGY_RECIPES),
      video: partly("Times in a video, no tracks", PRODIGY_INTERFACES),
      text: yes("Spans, classes and relations", PRODIGY_RECIPES),
      chats: partly("Compares prompts and models", "https://prodi.gy/docs/large-language-models"),
      talks: partly(
        "Prompts and models compete, one answer at a time",
        "https://prodi.gy/docs/large-language-models",
      ),
      agents: no("Not among the interfaces", PRODIGY_INTERFACES),
      audio: yes("Regions and transcripts", "https://prodi.gy/docs/audio-video"),
      documents: yes("With a plugin", PRODIGY_PLUGINS),
      clouds: no("Not among the interfaces", PRODIGY_INTERFACES),
      medical: no("Not among the interfaces", PRODIGY_INTERFACES),
      series: no("Not among the interfaces", PRODIGY_INTERFACES),
      click: partly("A plugin makes a mask of a box", PRODIGY_PLUGINS),
      learns: yes("From texts", "https://prodi.gy/docs/text-classification"),
      trains: yes("On texts", PRODIGY_RECIPES),
      takes: yes("It is yours", "https://prodi.gy/features"),
      own: yes("Anything Python can load", "https://prodi.gy/docs/computer-vision"),
      agreement: yes("With three measures", PRODIGY_RECIPES),
      review: partly("Settles what differs. Nothing is sent back", PRODIGY_RECIPES),
      search: yes("With a plugin", PRODIGY_PLUGINS),
      signOn: yes("OpenID Connect", "https://prodi.gy/docs/sso"),
      servers: yes("Always", "https://prodi.gy/docs/deployment"),
      offline: yes("Once it is installed", "https://prodi.gy/features"),
      source: partly("Closed, but buyers get the Python code", "https://prodi.gy/docs"),
      hosted: no("You run it yourself", "https://prodi.gy/docs"),
    },
  },
  {
    name: "Argilla",
    price: { text: "$0", note: "The only edition", link: ARGILLA_FAQ },
    has: {
      images: partly("Questions about a picture, no boxes or masks", ARGILLA_FAQ),
      video: partly("Shown by a field of your own, no tracks", ARGILLA_FAQ),
      text: yes("Spans, classes and ratings", ARGILLA_DATASETS),
      chats: yes("Rank, rate and correct answers", ARGILLA_DATASETS),
      talks: no("Shows conversations that are there already", ARGILLA_DATASETS),
      audio: partly("Played by a field of your own, no times", ARGILLA_FAQ),
      clouds: partly(
        "Shown by a field of your own, no cuboids",
        "https://docs.argilla.io/latest/how_to_guides/custom_fields/",
      ),
      learns: no("It trains no models", ARGILLA_FAQ),
      trains: no("It trains no models", ARGILLA_FAQ),
      takes: no("It trains no models", ARGILLA_FAQ),
      own: yes("As suggestions, from Python", "https://github.com/argilla-io/argilla#readme"),
      agreement: partly(
        "Several answers for each record. We found no measure of agreement",
        "https://docs.argilla.io/latest/how_to_guides/distribution/",
      ),
      search: partly(
        "Records that are like another one",
        "https://docs.argilla.io/latest/how_to_guides/annotate/",
      ),
      signOn: yes(
        "OAuth and Keycloak",
        "https://docs.argilla.io/latest/reference/argilla-server/oauth2_configuration/",
      ),
      servers: yes("With Docker", ARGILLA_FAQ),
      source: yes("Apache 2.0", "https://github.com/argilla-io/argilla"),
      hosted: partly(
        "In a Hugging Face Space of your own",
        "https://docs.argilla.io/latest/getting_started/how-to-configure-argilla-on-huggingface/",
      ),
      people: partly("Partners that they name", ARGILLA_FAQ),
    },
  },
  {
    name: "doccano",
    price: { text: "$0", note: "The only edition", link: DOCCANO_README },
    has: {
      images: yes("Boxes, segments and classes", DOCCANO_KINDS),
      video: no("Not among the kinds of projects", DOCCANO_KINDS),
      text: yes("Spans, classes and relations", DOCCANO_README),
      chats: no("Not among the kinds of projects", DOCCANO_KINDS),
      talks: no("Not among the kinds of projects", DOCCANO_KINDS),
      agents: no("Not among the kinds of projects", DOCCANO_KINDS),
      audio: partly("Transcripts, no times", DOCCANO_KINDS),
      documents: no("Not among the kinds of projects", DOCCANO_KINDS),
      clouds: no("Not among the kinds of projects", DOCCANO_KINDS),
      medical: no("Not among the kinds of projects", DOCCANO_KINDS),
      series: no("Not among the kinds of projects", DOCCANO_KINDS),
      own: yes(
        "From an address of your own",
        "https://github.com/doccano/doccano/blob/master/docs/advanced/auto_labelling_config.md",
      ),
      agreement: partly(
        "Several people can label. Measuring agreement is an open request",
        "https://github.com/doccano/doccano/issues?q=inter-annotator+agreement",
      ),
      review: partly(
        "An approver marks what is right",
        "https://github.com/doccano/doccano/blob/master/backend/examples/models.py",
      ),
      signOn: yes(
        "OAuth and OpenID Connect",
        "https://github.com/doccano/doccano/blob/master/docs/advanced/oauth2_settings.md",
      ),
      servers: yes("With pip or Docker", DOCCANO_README),
      source: yes("MIT", "https://github.com/doccano/doccano/blob/master/LICENSE"),
    },
  },
];
