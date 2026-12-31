/** Making label schemas, from the list, the templates and what people paste. */
import { useNavigate } from "react-router";
import { api, http, refresh } from "@/api/client";
import { plural } from "@/lib/format";
import { useOrg } from "@/shell/me";
import { confirm, type Modality, toast, toastError } from "@/ui";
import { complete, type LabelSchema } from "./edits";

/** Creates a label schema and opens it. */
export function useCreate() {
  const org = useOrg();
  const go = useNavigate();
  const { mutateAsync, isPending } = api.useMutation("post", "/orgs/{org_id}/ontologies");
  const create = async (
    name: string,
    label_schema: LabelSchema,
    more: { modality?: Modality; description?: string | null } = {},
  ) => {
    try {
      const made = await mutateAsync({
        params: { path: { org_id: org.id } },
        body: { name, label_schema, description: more.description ?? null },
      });
      void refresh("/orgs/{org_id}/ontologies");
      if (more.modality) rememberModality(made.id, more.modality);
      go(`/schemas/${made.id}`);
    } catch (error) {
      toastError(error);
    }
  };
  return { create, creating: isPending };
}

/** Copies what is in a label schema now, with its draft. */
export async function contentsOf(ontologyId: string): Promise<LabelSchema> {
  const { data } = await http.GET("/ontologies/{ontology_id}", {
    params: { path: { ontology_id: ontologyId } },
  });
  return complete(data!.draft ?? data!.latest?.label_schema);
}

/** Asks, then deletes. Returns whether it is gone. */
export async function deleteSchema(schema: {
  id: string;
  name: string;
  class_count: number;
  question_count: number;
}): Promise<boolean> {
  const parts = [
    schema.class_count && plural(schema.class_count, "class", "classes"),
    schema.question_count && plural(schema.question_count, "question"),
  ].filter(Boolean);
  const sure = await confirm({
    title: `Delete “${schema.name}”?`,
    body: `${parts.length ? `Its ${parts.join(" and ")} and all` : "All"} versions are deleted for everybody. This cannot be undone.`,
    action: "Delete label schema",
    danger: true,
  });
  if (!sure) return false;
  try {
    await http.DELETE("/ontologies/{ontology_id}", {
      params: { path: { ontology_id: schema.id } },
    });
    void refresh("/orgs/{org_id}/ontologies");
    toast(`Deleted “${schema.name}”`);
    return true;
  } catch (error) {
    toastError(error);
    return false;
  }
}

const key = (id: string) => `oa-schema-data-${id}`;

/** Which kind of data somebody tries a schema on. The schema itself does not say. */
export const rememberModality = (id: string, modality: Modality): void =>
  localStorage.setItem(key(id), modality);
export const rememberedModality = (id: string): Modality | null =>
  localStorage.getItem(key(id)) as Modality | null;
