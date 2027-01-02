/** How to get labels out of other tools, from what their documentation says. */
import type { ReactNode } from "react";
import { Code } from "@/ui";

export interface Tool {
  id: string;
  name: string;
  /** What it gives people to take away. */
  takes: string;
  /** Where it is not something to export from. */
  question?: string;
  steps: ReactNode[];
  /** Label Studio keeps the setup of a project apart from its tasks. */
  hasConfig?: boolean;
}

const B = ({ children }: { children: ReactNode }) => (
  <strong className="font-medium text-ink">{children}</strong>
);

export const TOOLS: Tool[] = [
  {
    id: "label-studio",
    name: "Label Studio",
    takes: "JSON",
    hasConfig: true,
    steps: [
      <>
        Open the project, click <B>Export</B>, choose <B>JSON</B>, and click <B>Export</B> again.
        Not JSON-MIN.
      </>,
      <>
        Open <B>Settings</B>, <B>Labeling Interface</B>, <B>Code</B>, and copy the configuration.
        Paste it below.
      </>,
      <>
        If files were uploaded, add their folder too. It is in the data directory of Label Studio (
        <code className="whitespace-nowrap font-mono text-small">--data-dir</code>).
      </>,
    ],
  },
  {
    id: "argilla",
    name: "Argilla",
    takes: "A dataset saved to disk",
    steps: [
      <>
        Save the dataset with its settings, and pack it:
        <Code className="mt-2">
          {
            'import shutil\n\ndataset = client.datasets(name="my-dataset", workspace="my-workspace")\ndataset.to_disk("argilla-export")\nshutil.make_archive("argilla-export", "zip", "argilla-export")'
          }
        </Code>
      </>,
      <>Add argilla-export.zip here.</>,
    ],
  },
  {
    id: "doccano",
    name: "doccano",
    takes: "JSONL",
    steps: [
      <>
        On the page <B>Dataset</B> of the project, open <B>Action</B>, <B>Export Dataset</B>.
      </>,
      <>
        Choose <B>JSONL</B>, click <B>Export</B>, and add the file here.
      </>,
    ],
  },
  {
    id: "prodigy",
    name: "Prodigy",
    takes: "JSONL from db-out",
    steps: [
      <>
        Write the dataset to a file, and add it here:
        <Code className="mt-2">{"prodigy db-out my_dataset > my_dataset.jsonl"}</Code>
      </>,
    ],
  },
  {
    id: "cvat",
    name: "CVAT",
    takes: "CVAT for image or for video",
    steps: [
      <>
        In the project, open <B>Actions</B>, <B>Export dataset</B>. Choose <B>CVAT for image</B>, or{" "}
        <B>CVAT for video</B> for videos, turn on <B>Save images</B> if you can, and click <B>OK</B>
        .
      </>,
      <>
        Download the file from the page <B>Requests</B>, and add it here. Without images in it, add
        their folder too, and for videos the videos themselves.
      </>,
    ],
  },
  {
    id: "labelbox",
    name: "Labelbox",
    takes: "JSON",
    steps: [
      <>
        Open the project, <B>Data Rows</B>. Click <B>All</B> with the number of data rows, and{" "}
        <B>Export data</B>.
      </>,
      <>
        Click <B>Select all</B>, so that the names of people are in it, and then <B>Export JSON</B>.
        Download the file under <B>Notifications</B>, behind the bell.
      </>,
      <>
        Add the file here, together with the folder of your pictures, recordings or texts. The
        export does not have them.
      </>,
    ],
  },
  {
    id: "ground-truth",
    name: "SageMaker Ground Truth",
    takes: "The output manifest",
    steps: [
      <>
        In S3, open the output location of the labeling job, the folder with the name of the job,
        then <B>manifests</B>, <B>output</B>. Download <B>output.manifest</B>. After several jobs,
        it is that of the last one.
      </>,
      <>
        Add the file here, together with the folder of your pictures, or connect their bucket first.
      </>,
    ],
  },
  {
    id: "elan",
    name: "ELAN and Praat",
    question: "Add recordings with their files",
    takes: ".eaf and TextGrid",
    steps: [
      <>
        Add the folder with the recordings and the files beside them. A file belongs to the
        recording with the same name, and an .eaf file also to the one that it mentions.
      </>,
      <>Each tier becomes a class, and lies in another as its tier does.</>,
    ],
  },
  {
    id: "folder",
    name: "COCO, YOLO, VOC",
    question: "Add your folder",
    takes: "Also VIA, brat, Whisper, OpenAnnotate, tables",
    steps: [
      <>
        <B>Pictures</B> with COCO, YOLO (and its data.yaml), Pascal VOC, LabelMe, VIA, GeoJSON, CSV
        or Excel files, or with a mask for each photo.
      </>,
      <>
        <B>Recordings</B> with subtitles, RTTM, TextGrid, .eaf files, the JSON of Whisper, Hugging
        Face, Amazon Transcribe, Deepgram or AssemblyAI, or a table with a file on each line.
      </>,
      <>
        <B>Texts</B> from brat (.txt and .ann), or as JSON or Parquet from spaCy, NER Annotator,
        GLiNER or Hugging Face.
      </>,
      <>
        <B>A folder for each class</B>, as in cats/1.jpg, without any other file.
      </>,
      <>
        <B>Exports of OpenAnnotate</B>, also from another installation.
      </>,
    ],
  },
];
