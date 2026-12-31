/** Pictures in the instructions of a project, and how they are written there. */
import { http, refresh } from "./client";

/** Keeps a picture on the server and returns its address. */
export async function keepPicture(project_id: string, picture: Blob): Promise<string> {
  const { data } = await http.POST("/projects/{project_id}/pictures", {
    params: { path: { project_id } },
    body: picture as Blob & string, // the types know only text
    bodySerializer: (body) => body,
    headers: { "Content-Type": picture.type || "application/octet-stream" },
  });
  return data!.url;
}

/** A picture as Markdown. What it shows stands below it. */
export const pictureIn = (url: string, shows: string): string =>
  `![${shows
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[[\]\\]/g, "\\$&")}](${url})`;

/** The text with one more example at its end, side by side with those that are there. */
export function withExample(text: string, picture: string): string {
  const before = text.trimEnd();
  const endsWithOne = /(^|\n)!\[.*\]\(\S*\)$/.test(before);
  if (endsWithOne) return `${before}\n${picture}`;
  return `${before}${before && "\n\n"}## Examples\n\n${picture}`;
}

/** Adds a picture to the instructions, and returns them as they are now. */
export async function addExample(
  project_id: string,
  picture: Blob,
  shows: string,
): Promise<string> {
  const url = await keepPicture(project_id, picture);
  const params = { path: { project_id } };
  // Somebody may have changed the instructions since this page was opened.
  const { data } = await http.GET("/projects/{project_id}", { params });
  const instructions = withExample(data!.instructions, pictureIn(url, shows));
  await http.PATCH("/projects/{project_id}", { params, body: { instructions } });
  await refresh("/projects/{project_id}");
  return instructions;
}
