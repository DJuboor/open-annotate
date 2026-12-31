import { type FormEvent, useState } from "react";
import { useNavigate } from "react-router";
import { api, queries } from "@/api/client";
import { FormError, fieldError } from "@/pages/auth/Frame";
import { switchOrg, useMe } from "@/shell/me";
import { Button, ButtonLink, Field, Input } from "@/ui";
import { StepPage } from "../steps";

const PAGE = { title: "New organization", back: { to: "/", label: "Home" } };

export default function NewOrganization() {
  const me = useMe();
  const go = useNavigate();
  const [name, setName] = useState("");
  const create = api.useMutation("post", "/orgs", {
    onSuccess: async (org) => {
      await queries.refetchQueries({ queryKey: ["get", "/me"] });
      switchOrg(org.id);
      go("/", { replace: true });
    },
  });
  if (me.account_locked) {
    return (
      <StepPage
        {...PAGE}
        question="You can be in one organization only"
        description="You signed in with single sign-on, which opens that one. Sign in with a password to create another."
      >
        <ButtonLink to="/" size="lg" variant="primary">
          Go home
        </ButtonLink>
      </StepPage>
    );
  }
  const submit = (event: FormEvent) => {
    event.preventDefault();
    create.mutate({ body: { name: name.trim() } });
  };
  return (
    <StepPage
      {...PAGE}
      question="What is the new organization called?"
      description="It has its own projects, data and members. Nothing is shared with your other organizations."
    >
      <form onSubmit={submit} noValidate className="max-w-md space-y-5">
        <Field label="Name" error={fieldError(create.error, "name")}>
          <Input
            size="lg"
            autoFocus
            maxLength={200}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <FormError error={create.error} />
        <Button
          type="submit"
          size="lg"
          variant="primary"
          loading={create.isPending}
          disabled={!name.trim()}
          className="max-sm:w-full"
        >
          Create organization
        </Button>
      </form>
    </StepPage>
  );
}
