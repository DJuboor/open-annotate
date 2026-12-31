import { expect, test } from "vitest";
import { issuerFrom, vendorOf } from "./vendors";

test("a tenant ID becomes the issuer of that tenant, and anything else stays", () => {
  expect(issuerFrom(" 72F988BF-86f1-41af-91ab-2d7cd011db47 ")).toBe(
    "https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/v2.0",
  );
  expect(issuerFrom("https://acme.okta.com")).toBe("https://acme.okta.com");
});

test("the provider is known from its address before its name", () => {
  const oidc = (name: string, issuer: string | null) =>
    vendorOf({ name, config: { protocol: "oidc", issuer, client_id: "" } });
  expect(oidc("Okta", null)).toBe("okta");
  expect(oidc("Okta (old name)", "https://sso.acme.com/realms/x")).toBe("keycloak");
  expect(oidc("Company login", "https://accounts.google.com")).toBe("google");
  expect(oidc("Company login", "https://id.acme.com")).toBe("other");
});
