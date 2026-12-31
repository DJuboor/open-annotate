/** Puts what is on the screen into the instructions, so a hard case is explained once for everybody. */
import { useEffect, useState } from "react";
import { create } from "zustand";
import { addExample } from "@/api/pictures";
import { Button, Dialog, Field, Segmented, Textarea, toast, toastError } from "@/ui";
import { useEditor, useSession } from "../context";
import type { EditorSession } from "../session";
import { markRead, useInstructions } from "./Instructions";

const useShown = create<{ picture: Blob | null }>()(() => ({ picture: null }));

/** Takes a picture of the work as it is now, and asks what it shows. */
export async function askAboutExample(session: EditorSession): Promise<void> {
  try {
    useShown.setState({ picture: await session.picture!() });
  } catch {
    toastError(
      new Error(
        "The bucket of this file does not let the page read it. Its page in Settings, Storage shows the rule that is missing",
      ),
    );
  }
}

const VERDICTS = [
  { value: "Right", label: "Right" },
  { value: "Wrong", label: "Wrong" },
  { value: "", label: "Neither" },
];

export function Example() {
  const { picture } = useShown();
  return picture && <Asked key={picture.size} picture={picture} />;
}

function Asked({ picture }: { picture: Blob }) {
  const session = useSession();
  const project = useEditor((s) => s.workspace.project);
  const instructions = useInstructions();
  const [verdict, setVerdict] = useState("Right");
  const [words, setWords] = useState("");
  const [isSending, setIsSending] = useState(false);
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const made = URL.createObjectURL(picture);
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [picture]);
  const close = () => useShown.setState({ picture: null });
  const send = async () => {
    setIsSending(true);
    try {
      const shows = [verdict, words.trim()].filter(Boolean).join(": ");
      const written = await addExample(project.id, picture, shows);
      markRead(project.id, written);
      session.store.setState(({ workspace }) => ({
        workspace: { ...workspace, project: { ...workspace.project, instructions: written } },
      }));
      const show = { label: "Show", run: instructions.toggle };
      toast("It is in the instructions now", instructions.isOpen ? undefined : show);
      close();
    } catch (error) {
      toastError(error);
    }
    setIsSending(false);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && close()}
      title="Add an example to the instructions"
      description="Everybody who labels sees the instructions again before they go on."
      onSubmit={() => void send()}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" variant="primary" loading={isSending} disabled={!words.trim()}>
            Add the example
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <img
          src={url}
          alt="The work as it is on the screen"
          className="mx-auto max-h-64 rounded-md bg-stage"
        />
        <Segmented
          aria-label="Whether this is right"
          value={verdict}
          onChange={setVerdict}
          options={VERDICTS}
        />
        <Field label="What does it show?">
          <Textarea
            rows={2}
            value={words}
            placeholder="The mirrors belong to the car"
            onChange={(e) => setWords(e.target.value)}
          />
        </Field>
      </div>
    </Dialog>
  );
}
