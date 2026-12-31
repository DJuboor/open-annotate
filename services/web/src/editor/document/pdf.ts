/**
 * PDF.js with everything it needs from our own server. Fonts, character maps and decoders are
 * loaded only when a document asks for them. The legacy build works in browsers of the last few
 * years, the other one only in the newest.
 */

import type { PDFDocumentProxy } from "pdfjs-dist";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import worker from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";

export { pdfjs };

const files = {
  ...import.meta.glob<string>("/node_modules/pdfjs-dist/{cmaps/*.bcmap,wasm/*.wasm}", {
    query: "?url&no-inline",
    import: "default",
    eager: true,
  }),
  ...import.meta.glob<string>("/node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}", {
    query: "?url&no-inline",
    import: "default",
    eager: true,
  }),
};

async function load(folder: string, name: string): Promise<Uint8Array> {
  const address = files[`/node_modules/pdfjs-dist/${folder}/${name}`];
  const answer = address ? await fetch(address) : null;
  if (!answer?.ok) throw new Error(`${folder}/${name} is missing`);
  return new Uint8Array(await answer.arrayBuffer());
}

class CMaps {
  fetch = async ({ name }: { name: string }) => ({
    cMapData: await load("cmaps", `${name}.bcmap`),
    isCompressed: true,
  });
}
class Fonts {
  fetch = ({ filename }: { filename: string }) => load("standard_fonts", filename);
}
class Decoders {
  fetch = ({ filename }: { filename: string }) => load("wasm", filename);
}

/** Opens a document. The promise fails with a sentence for the person who wants to see it. */
export function openPdf(url: string): { ready: Promise<PDFDocumentProxy>; close: () => void } {
  pdfjs.GlobalWorkerOptions.workerSrc = worker;
  const task = pdfjs.getDocument({
    url,
    CMapReaderFactory: CMaps,
    StandardFontDataFactory: Fonts,
    WasmFactory: Decoders,
    useWorkerFetch: false,
    isEvalSupported: false,
    verbosity: pdfjs.VerbosityLevel.ERRORS,
  });
  task.onPassword = () => {
    throw new Error("password");
  };
  return {
    ready: task.promise.catch((error: unknown) => {
      throw new Error(whatIsWrong(error));
    }),
    close: () => void task.destroy(),
  };
}

function whatIsWrong(error: unknown): string {
  const { name, message } = error as Error;
  if (name === "PasswordException" || /password/i.test(message))
    return "This PDF needs a password. Remove the password and upload it again.";
  if (name === "InvalidPDFException" || name === "FormatError")
    return "This PDF is damaged and cannot be opened.";
  return "This PDF could not be loaded. Check your connection, or whether the file still exists.";
}
