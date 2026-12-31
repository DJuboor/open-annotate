import { useParams } from "react-router";
import { ApiError, api } from "@/api/client";
import { ButtonLink, LoadError } from "@/ui";
import { AuthPage, FormError, Go } from "./Frame";

/** Where the link leads that went to the new address of an account. */
export default function NewEmail() {
  const { token = "" } = useParams();
  const params = { path: { token } };
  const link = api.useQuery("get", "/auth/email/{token}", { params }, { retry: false });
  const change = api.useMutation("post", "/auth/email/{token}");

  if (change.isSuccess) {
    return (
      <AuthPage
        title="Your address is changed"
        description={`From now on you sign in with ${link.data?.email}. Your password stays the same.`}
      >
        <ButtonLink to="/" reloadDocument variant="primary" size="lg">
          Go to your work
        </ButtonLink>
      </AuthPage>
    );
  }
  const problem = change.error ?? link.error;
  if (problem instanceof ApiError && problem.status === 410) {
    return (
      <AuthPage
        title="This link no longer works"
        description="It was used already, or it is more than an hour old. Change the address in your account again to get a new one."
      >
        <ButtonLink to="/account" variant="primary" size="lg">
          Your account
        </ButtonLink>
      </AuthPage>
    );
  }
  if (link.error) return <LoadError error={link.error} retry={link.refetch} className="pt-40" />;
  if (!link.data) return null;
  return (
    <AuthPage
      title="Use this address?"
      description={
        <>
          You sign in with <strong className="font-[560] text-ink">{link.data.email}</strong> from
          now on, and no longer with {link.data.was}.
        </>
      }
    >
      <FormError error={change.error} />
      <Go
        type="button"
        className="mt-4 w-full"
        loading={change.isPending}
        onClick={() => change.mutate({ params })}
      >
        Use this address
      </Go>
    </AuthPage>
  );
}
