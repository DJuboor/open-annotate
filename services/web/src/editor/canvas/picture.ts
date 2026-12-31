import { useEffect, useState } from "react";

export interface Picture {
  image: HTMLImageElement;
  /** Whether scripts may read its pixels. A bucket without a CORS rule allows only showing it. */
  readable: boolean;
}

function load(url: string, readable: boolean): Promise<Picture> {
  const image = new Image();
  if (readable) image.crossOrigin = "anonymous";
  image.decoding = "async";
  image.src = url;
  return image.decode().then(() => ({ image, readable }));
}

const KEPT = 6; // this task, the one before and the one after, each with its small picture
const kept = new Map<string, { asked: Promise<Picture>; picture?: Picture }>();

/** Loads a picture before it is shown, so it appears at once and complete. */
export function loadPicture(url: string): Promise<Picture> {
  const known = kept.get(url);
  if (known) return known.asked;
  const entry: { asked: Promise<Picture>; picture?: Picture } = {
    asked: load(url, true).catch(() => load(url, false)),
  };
  kept.set(url, entry);
  for (const old of kept.keys()) if (kept.size > KEPT) kept.delete(old);
  entry.asked.then(
    (picture) => {
      entry.picture = picture;
    },
    () => kept.delete(url), // somebody may try again
  );
  return entry.asked;
}

/** The picture behind an address: undefined while it loads, null when it cannot be shown. */
export function usePicture(url: string | null): Picture | null | undefined {
  const [loaded, setLoaded] = useState<{ url: string; picture: Picture | null }>();
  useEffect(() => {
    if (!url) return;
    let current = true;
    loadPicture(url).then(
      (picture) => current && setLoaded({ url, picture }),
      () => current && setLoaded({ url, picture: null }),
    );
    return () => {
      current = false;
    };
  }, [url]);
  if (!url) return null;
  return loaded?.url === url ? loaded.picture : kept.get(url)?.picture;
}
