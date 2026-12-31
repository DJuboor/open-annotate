/**
 * What to do at each identity provider, with the names its own pages use, so nobody has to
 * translate between "ACS URL" and "Reply URL".
 */
import type { ReactNode } from "react";
import type { Schemas } from "@/api/client";
import { CopyButton } from "@/ui";

type Connection = Schemas["SsoOut"];
export type Vendor = "okta" | "entra" | "google" | "keycloak" | "other";
export type Protocol = "oidc" | "saml";

export const VENDORS: Record<Vendor, string> = {
  okta: "Okta",
  entra: "Microsoft Entra ID",
  google: "Google Workspace",
  keycloak: "Keycloak",
  other: "Another provider",
};
export const PROTOCOLS: Record<Protocol, string> = { oidc: "OpenID Connect", saml: "SAML 2.0" };

/** Which provider a connection leads to, from its addresses or else from its name. */
export function vendorOf({ name, config }: Pick<Connection, "name" | "config">): Vendor {
  const address = (config.protocol === "saml" ? config.entity_id : config.issuer) || "";
  const known: [Vendor, RegExp][] = [
    ["entra", /microsoftonline|sts\.windows\.net|entra|azure/i],
    ["google", /google/i],
    ["okta", /okta/i],
    ["keycloak", /keycloak|\/realms\//i],
  ];
  const found =
    known.find(([, words]) => words.test(address)) ?? known.find(([, w]) => w.test(name));
  return found?.[0] ?? "other";
}

/** Whether it has everything that signing in needs. */
export const isComplete = ({ config }: Pick<Connection, "config">): boolean =>
  config.protocol === "saml"
    ? !!(config.entity_id && config.sso_url && config.certificate)
    : !!(config.issuer && config.client_id);

/** People at Microsoft find a tenant ID, not an issuer. Both work in the field. */
export function issuerFrom(text: string): string {
  const typed = text.trim();
  return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(typed)
    ? `https://login.microsoftonline.com/${typed.toLowerCase()}/v2.0`
    : typed;
}

/** The value for a field at the provider, under the name it has there. */
function Put({ name, value }: { name: string; value: string }) {
  return (
    <div className="mt-2 grid items-center gap-x-4 gap-y-1 rounded-sm bg-hover py-1.5 pr-1.5 pl-3 sm:grid-cols-[13rem_1fr_auto]">
      <span className="text-ink-2 text-small">{name}</span>
      <code className="min-w-0 select-all font-mono text-caption [overflow-wrap:anywhere]">
        {value}
      </code>
      <CopyButton text={value} size="xs" />
    </div>
  );
}

/** A name exactly as it stands on a page of the provider. */
const B = ({ children }: { children: ReactNode }) => (
  <strong className="font-medium">{children}</strong>
);

/** What to do at the provider before it can give us anything. */
export function register(vendor: Vendor, c: Connection): ReactNode[] {
  const callback = c.callback_url;
  if (c.config.protocol !== "saml") {
    switch (vendor) {
      case "okta":
        return [
          <>
            In the Okta Admin Console, open <B>Applications</B>, then <B>Applications</B>, and
            choose <B>Create App Integration</B>.
          </>,
          <>
            Choose <B>OIDC - OpenID Connect</B> and <B>Web Application</B>.
          </>,
          <>
            Keep the grant type <B>Authorization Code</B>, and enter:
            <Put name="Sign-in redirect URIs" value={callback} />
          </>,
          <>
            Under <B>Assignments</B>, choose who may use it, then <B>Save</B>.
          </>,
        ];
      case "entra":
        return [
          <>
            In the Microsoft Entra admin center, open <B>App registrations</B> and choose{" "}
            <B>New registration</B>.
          </>,
          <>
            For <B>Supported account types</B>, choose accounts in this organizational directory
            only. For <B>Redirect URI</B>, choose the platform <B>Web</B> and enter:
            <Put name="Redirect URI" value={callback} />
          </>,
          <>
            Open <B>Certificates &amp; secrets</B>, choose <B>New client secret</B>, and copy its{" "}
            <B>Value</B>, not the Secret ID. Note when it expires: nobody can sign in after that day
            until you enter a new one here.
          </>,
        ];
      case "google":
        return [
          <>
            In the Google Cloud console, open <B>APIs &amp; Services</B>, then{" "}
            <B>OAuth consent screen</B>, and choose the audience <B>Internal</B>.
          </>,
          <>
            Open <B>Credentials</B>, then <B>Create credentials</B>, then <B>OAuth client ID</B>,
            and choose the application type <B>Web application</B>. Enter:
            <Put name="Authorized redirect URIs" value={callback} />
          </>,
        ];
      case "keycloak":
        return [
          <>
            In the Keycloak admin console, choose your realm, open <B>Clients</B> and choose{" "}
            <B>Create client</B> with the type <B>OpenID Connect</B>. Any <B>Client ID</B> works,
            for example openannotate.
          </>,
          <>
            Turn on <B>Client authentication</B> and keep <B>Standard flow</B>.
          </>,
          <>
            Enter this and save:
            <Put name="Valid redirect URIs" value={callback} />
          </>,
        ];
      default:
        return [
          <>
            Register a web application that uses the authorization code flow. PKCE is used as well.
            <Put name="Redirect URI" value={callback} />
          </>,
          <>
            Allow the scopes <B>openid</B>, <B>email</B> and <B>profile</B>. ID tokens must be
            signed with RS256 or another algorithm with a public key, not HS256.
          </>,
        ];
    }
  }
  const entity = c.metadata_url ?? "";
  switch (vendor) {
    case "okta":
      return [
        <>
          In the Okta Admin Console, open <B>Applications</B>, then <B>Applications</B>, choose{" "}
          <B>Create App Integration</B> and then <B>SAML 2.0</B>.
        </>,
        <>
          Enter these, and keep <B>Use this for Recipient URL and Destination URL</B> ticked:
          <Put name="Single sign-on URL" value={callback} />
          <Put name="Audience URI (SP Entity ID)" value={entity} />
        </>,
        <>
          For <B>Name ID format</B>, choose <B>Persistent</B>.
        </>,
        <>
          Under <B>Attribute Statements</B>, add:
          <Put name="Name: email" value="user.email" />
          <Put name="Name: firstName" value="user.firstName" />
          <Put name="Name: lastName" value="user.lastName" />
        </>,
        <>
          Finish, then choose on the tab <B>Assignments</B> who may use it.
        </>,
      ];
    case "entra":
      return [
        <>
          In the Microsoft Entra admin center, open <B>Enterprise applications</B>, choose{" "}
          <B>New application</B>, then <B>Create your own application</B>, and the option for an
          application that is not in the gallery.
        </>,
        <>
          Open <B>Single sign-on</B>, then <B>SAML</B>, and edit <B>Basic SAML Configuration</B>:
          <Put name="Identifier (Entity ID)" value={entity} />
          <Put name="Reply URL (ACS URL)" value={callback} />
        </>,
        <>
          Under <B>Attributes &amp; Claims</B>, set the format of <B>Unique User Identifier</B> to{" "}
          <B>Persistent</B>. The other claims are right as they are.
        </>,
        <>
          Under <B>Users and groups</B>, choose who may use it.
        </>,
      ];
    case "google":
      return [
        <>
          In the Google Admin console, open <B>Apps</B>, then <B>Web and mobile apps</B>, then{" "}
          <B>Add app</B>, then <B>Add custom SAML app</B>.
        </>,
        <>
          On the page with the Google details, choose <B>Download metadata</B> and keep the file for
          the next step here.
        </>,
        <>
          On the page <B>Service provider details</B>, enter these and choose the Name ID format{" "}
          <B>PERSISTENT</B>:
          <Put name="ACS URL" value={callback} />
          <Put name="Entity ID" value={entity} />
        </>,
        <>
          Under <B>Attributes</B>, add these:
          <Put name="Primary email" value="email" />
          <Put name="First name" value="firstName" />
          <Put name="Last name" value="lastName" />
        </>,
        <>
          Finish, then turn the app <B>ON</B> under <B>User access</B>. Google can need some minutes
          until it works.
        </>,
      ];
    case "keycloak":
      return [
        <>
          In the Keycloak admin console, choose your realm, open <B>Clients</B> and choose{" "}
          <B>Import client</B>. Upload{" "}
          <a
            href={entity}
            download="openannotate-metadata.xml"
            className="text-accent-ink underline"
          >
            our metadata file
          </a>
          , or create a client of the type <B>SAML</B> with:
          <Put name="Client ID" value={entity} />
          <Put name="Valid redirect URIs" value={callback} />
        </>,
        <>
          For <B>Name ID format</B>, choose <B>persistent</B>. Turn on <B>Sign assertions</B>.
        </>,
        <>
          On the tab <B>Keys</B>, turn off <B>Client signature required</B> and{" "}
          <B>Encrypt assertions</B>.
        </>,
        <>
          Under <B>Client scopes</B>, open the dedicated scope and add the predefined mapper{" "}
          <B>X500 email</B>.
        </>,
      ];
    default:
      return [
        <>
          Create a SAML 2.0 application, from{" "}
          <a
            href={entity}
            download="openannotate-metadata.xml"
            className="text-accent-ink underline"
          >
            our metadata file
          </a>{" "}
          or with these values:
          <Put name="ACS URL" value={callback} />
          <Put name="Entity ID and audience" value={entity} />
        </>,
        <>
          Have it send a persistent <B>NameID</B> and an attribute named <B>email</B>. The
          attributes <B>displayName</B>, or <B>firstName</B> and <B>lastName</B>, are used when they
          are there.
        </>,
        <>Sign the assertion or the response with SHA-256, and do not encrypt it.</>,
      ];
  }
}

/** Where each value stands at the provider, to show below its field. */
export const FIND: Record<
  Vendor,
  {
    issuer: string;
    clientId: string;
    secret: string;
    metadata: string;
    entityId: string;
    ssoUrl: string;
    certificate: string;
  }
> = {
  okta: {
    issuer: "The address of your Okta organization, such as https://acme.okta.com, without -admin.",
    clientId: "On the tab General: Client ID.",
    secret: "On the tab General, under Client secrets.",
    metadata: "On the tab Sign On, under SAML 2.0: Metadata URL.",
    entityId: "In Okta: Identity Provider Issuer.",
    ssoUrl: "In Okta: Identity Provider Single Sign-On URL.",
    certificate: "In Okta: X.509 Certificate.",
  },
  entra: {
    issuer: "Paste the Directory (tenant) ID from the page Overview. It becomes the full address.",
    clientId: "On the page Overview: Application (client) ID.",
    secret: "The Value of the client secret, which Microsoft shows only right after creating it.",
    metadata: "On the page Single sign-on, under SAML Certificates: App Federation Metadata Url.",
    entityId: "In Entra: Microsoft Entra Identifier.",
    ssoUrl: "In Entra: Login URL.",
    certificate: "In Entra: Certificate (Base64).",
  },
  google: {
    issuer: "The same for everybody at Google.",
    clientId: "Shown after creating the client: Client ID.",
    secret: "Shown after creating the client: Client secret.",
    metadata: "The file from Download metadata. Google publishes it at no address.",
    entityId: "In Google: Entity ID.",
    ssoUrl: "In Google: SSO URL.",
    certificate: "In Google: Certificate.",
  },
  keycloak: {
    issuer: "The address of the realm, such as https://sso.example.com/realms/acme.",
    clientId: "The Client ID that you chose.",
    secret: "On the tab Credentials: Client Secret.",
    metadata: "Under Realm settings, at Endpoints: the link SAML 2.0 Identity Provider Metadata.",
    entityId: "The address of the realm.",
    ssoUrl: "The address of the realm, followed by /protocol/saml.",
    certificate: "Under Realm settings, Keys: the certificate of the RS256 key.",
  },
  other: {
    issuer: "The address before /.well-known/openid-configuration.",
    clientId: "Also called application ID.",
    secret: "Leave it empty for a public client without a secret.",
    metadata: "The address of the metadata, or the XML itself.",
    entityId: "Also called issuer.",
    ssoUrl: "Its sign-in address for the binding HTTP-Redirect.",
    certificate: "The certificate it signs with, as PEM or base64.",
  },
};
