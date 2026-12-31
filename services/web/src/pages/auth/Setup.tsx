import { type FormEvent, useState } from "react";
import { Navigate, useLocation, useNavigate } from "react-router";
import { api, queries } from "@/api/client";
import { switchOrg } from "@/shell/me";
import { LoadError } from "@/ui";
import { Answer, AuthPage, FormError, fieldError, Go, isEmail, NO_EMAIL } from "./Frame";

type Form = { name: string; email: string; password: string; organization: string };
interface Asked {
  field: keyof Form;
  title: string;
  description?: string;
  label: string;
  hint?: string;
  type?: string;
  autoComplete: string;
  /** What to say while the answer cannot be right. The server has the last word. */
  missing: (text: string) => string | false;
}

const QUESTIONS: Asked[] = [
  {
    field: "name",
    title: "What is your name?",
    description:
      "Nobody has used this installation yet. The first account is its owner, and everything stays on this server.",
    label: "Your name",
    autoComplete: "name",
    missing: (text) => !text.trim() && "Enter your name",
  },
  {
    field: "email",
    title: "What is your email address?",
    description: "You sign in with it.",
    label: "Email",
    type: "email",
    autoComplete: "username",
    missing: (text) => !isEmail(text) && NO_EMAIL,
  },
  {
    field: "password",
    title: "Choose a password",
    label: "Password",
    hint: "At least 10 characters",
    type: "password",
    autoComplete: "new-password",
    missing: (text) => text.length < 10 && "Use at least 10 characters",
  },
  {
    field: "organization",
    title: "What is your team called?",
    description: "Your lab, team or company. You can rename it later.",
    label: "Organization",
    autoComplete: "organization",
    missing: (text) => !text.trim() && "Enter a name",
  },
];

/** The first account and organization, once. */
export default function Setup() {
  const go = useNavigate();
  const status = api.useQuery("get", "/auth/status");
  // Each question is a step in the history of the browser, with the answers so far: the back button
  // goes one question back, and a page that is loaded again goes on. The password is not kept.
  const { state } = useLocation() as { state: (Partial<Form> & { at?: number }) | null };
  const [form, setForm] = useState<Form>(() => {
    const { name = "", email = "", organization = "" } = state ?? {};
    return { name, email, organization, password: "" };
  });
  const firstOpen = QUESTIONS.findIndex(({ field, missing }) => missing(form[field]));
  const at = Math.min(state?.at ?? 0, firstOpen < 0 ? QUESTIONS.length - 1 : firstOpen);
  const ask = (at: number) => {
    const { password: _, ...kept } = form;
    go(".", { state: { ...kept, at } });
  };
  const [wrong, setWrong] = useState<string>();
  const setUp = api.useMutation("post", "/auth/setup");
  const [leaving, setLeaving] = useState(false);

  if (status.error) {
    return <LoadError error={status.error} retry={status.refetch} className="pt-40" />;
  }
  if (!status.data) return null;
  if (!status.data.needs_setup && !leaving && !setUp.isPending) {
    return <Navigate to="/sign-in" replace />;
  }

  const { field, title, description, missing, ...input } = QUESTIONS[at]!;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const problem = missing(form[field]);
    if (problem) return setWrong(problem);
    if (at < QUESTIONS.length - 1) return ask(at + 1);
    try {
      const me = await setUp.mutateAsync({ body: { ...form, email: form.email.trim() } });
      setLeaving(true);
      switchOrg(me.organizations[0]!.id);
      queries.clear();
      go("/", { replace: true });
    } catch (error) {
      const refused = QUESTIONS.findIndex((q) => fieldError(error, q.field));
      if (refused >= 0) ask(refused);
    }
  };
  return (
    <AuthPage
      title={title}
      description={description}
      step={[at + 1, QUESTIONS.length]}
      onBack={at ? () => go(-1) : undefined}
    >
      <form onSubmit={submit} noValidate>
        {/* Tells password managers which account the password belongs to. */}
        {field === "password" && (
          <input type="text" autoComplete="username" value={form.email} readOnly hidden />
        )}
        <Answer
          key={field}
          autoFocus
          name={field}
          maxLength={field === "password" ? 1024 : 200}
          {...input}
          value={form[field]}
          error={wrong ?? fieldError(setUp.error, field)}
          onChange={(e) => {
            setForm({ ...form, [field]: e.target.value });
            setWrong(undefined);
            if (setUp.error) setUp.reset();
          }}
        />
        <div className="mt-4 empty:hidden">
          <FormError error={setUp.error} />
        </div>
        <Go loading={setUp.isPending || leaving} className="mt-4 w-full">
          {at < QUESTIONS.length - 1 ? "Continue" : "Create account"}
        </Go>
      </form>
    </AuthPage>
  );
}
