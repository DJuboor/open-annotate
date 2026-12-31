/** A PDF to scroll through. Pages are drawn when they come into view. */
import type { PDFDocumentProxy } from "pdfjs-dist";
import { useEffect, useRef, useState } from "react";
import { openPdf } from "@/editor/document/pdf";
import { count } from "@/lib/format";
import { messageOf, Notice, Skeleton } from "@/ui";

const FIRST = 40; // enough to know what a document is

export default function Pages({ url }: { url: string }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    let gone = false; // closing makes the promise fail, which says nothing about the next file
    const opening = openPdf(url);
    opening.ready.then(
      (opened) => gone || setPdf(opened),
      (problem) => gone || setError(problem),
    );
    return () => {
      gone = true;
      opening.close();
    };
  }, [url]);
  if (error) {
    return (
      <Notice tone="bad" className="m-6">
        {messageOf(error)}
      </Notice>
    );
  }
  if (!pdf) return <Skeleton className="absolute inset-0 size-full rounded-none" />;
  return (
    <div className="mx-auto max-w-4xl space-y-3 p-3 sm:p-6">
      {Array.from({ length: Math.min(pdf.numPages, FIRST) }, (_, i) => (
        <Sheet key={i} pdf={pdf} number={i + 1} />
      ))}
      {pdf.numPages > FIRST && (
        <p className="num py-2 text-center text-caption text-ink-3">
          The first {FIRST} of {count(pdf.numPages)} pages
        </p>
      )}
    </div>
  );
}

function Sheet({ pdf, number }: { pdf: PDFDocumentProxy; number: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const element = canvas.current!;
    let task: { cancel: () => void } | undefined;
    let gone = false;
    const draw = async () => {
      const page = await pdf.getPage(number);
      const scale = (element.clientWidth * devicePixelRatio) / page.getViewport({ scale: 1 }).width;
      const viewport = page.getViewport({ scale });
      if (gone) return;
      element.width = viewport.width;
      element.height = viewport.height;
      const drawing = page.render({ canvas: element, viewport });
      task = drawing;
      await drawing.promise;
    };
    const seen = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      seen.disconnect();
      draw().catch(() => {}); // leaving in the middle of a page is not an error
    });
    seen.observe(element);
    return () => {
      gone = true;
      seen.disconnect();
      task?.cancel();
    };
  }, [pdf, number]);
  return (
    <canvas
      ref={canvas}
      aria-label={`Page ${number}`}
      className="aspect-3/4 h-auto w-full bg-white"
    />
  );
}
