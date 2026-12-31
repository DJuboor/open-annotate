import { useState } from "react";
import { useNavigate } from "react-router";
import { http, refresh } from "@/api/client";
import { useLeaving } from "@/lib/leave";
import { DOCKED, useMedia } from "@/lib/media";
import { withNext } from "@/pages/auth/SignInForm";
import { useMemberActions } from "@/pages/members/actions";
import { SavedMark, useSavedText } from "@/pages/settings/parts";
import { switchOrg, useMe, useOrg } from "@/shell/me";
import { showShortcuts } from "@/shell/ShortcutHelp";
import { Avatar, Button, Field, Input, Kbd, Notice, Page, Panel, Section, Setting } from "@/ui";
import { Appearance } from "./Appearance";
import { EmailSetting } from "./Email";
import { PasswordSetting } from "./Password";
import { Sessions } from "./Sessions";
import { TwoStepSetting } from "./TwoStep";

export default function Account() {
  const me = useMe();
  const hasKeyboard = !useMedia(DOCKED);
  const [unsavedCodes, setUnsavedCodes] = useState(false);
  const name = useSavedText(me.name, async (text) => {
    await http.PATCH("/me", { body: { name: text } });
    await refresh("/me");
  });
  useLeaving(unsavedCodes ? "Your recovery codes are shown only once. Save them first." : null);
  return (
    <Page title="Your account" width="text">
      {me.account_locked && (
        <Notice className="mb-6" title="You signed in with single sign-on">
          Your organization manages your name, password and two-step sign-in.
        </Notice>
      )}
      <Section>
        <div className="flex items-center gap-4">
          <Avatar name={name.text.trim() || me.name} size="lg" />
          <div className="min-w-0">
            {me.account_locked && (
              <p className="font-[620] text-heading [overflow-wrap:anywhere]">{me.name}</p>
            )}
            <p className="text-body text-ink-2 [overflow-wrap:anywhere]">{me.email}</p>
          </div>
        </div>
        {!me.account_locked && (
          <Field
            label="Name"
            hint="What others see next to your work."
            error={name.error}
            className="mt-5 max-w-md"
          >
            <div className="flex items-center">
              <Input autoComplete="name" maxLength={200} {...name.field} />
              <SavedMark state={name.state} />
            </div>
          </Field>
        )}
      </Section>
      <Section title="Appearance" description="On this browser.">
        <Appearance />
      </Section>
      {!me.account_locked && (
        <>
          <Section title="Signing in">
            <Panel>
              <EmailSetting hasPassword={me.has_password} />
              <PasswordSetting hasPassword={me.has_password} />
              <TwoStepSetting isOn={me.mfa_enabled} onUnsaved={setUnsavedCodes} />
            </Panel>
          </Section>
          <Sessions />
        </>
      )}
      <Organizations />
      {hasKeyboard && (
        <Section title="Keyboard">
          <Panel>
            <Setting
              title="Shortcuts"
              description={
                <>
                  Press <Kbd keys="?" /> on any page to see the ones that work there.
                </>
              }
            >
              <Button onClick={showShortcuts}>Show shortcuts</Button>
            </Setting>
          </Panel>
        </Section>
      )}
    </Page>
  );
}

function Organizations() {
  const me = useMe();
  const { organizations, locked_organizations } = me;
  const current = useOrg();
  const { remove } = useMemberActions();
  const go = useNavigate();
  return (
    <Section title="Organizations">
      <Panel>
        {organizations.map((org) => (
          <Setting
            key={org.id}
            title={org.name}
            description={org.id === current.id ? `${org.role_name}, open now` : org.role_name}
          >
            {org.id === current.id ? (
              <Button size="sm" onClick={() => remove({ user: me })}>
                Leave…
              </Button>
            ) : (
              <Button
                size="sm"
                onClick={() => {
                  switchOrg(org.id);
                  go("/");
                }}
              >
                Open
              </Button>
            )}
          </Setting>
        ))}
        {locked_organizations?.map((org) => (
          <Setting
            key={org.id}
            title={org.name}
            description={
              org.needs === "two_step"
                ? "Opens only with two-step sign-in. Turn it on above."
                : org.sign_in_url
                  ? "Opens only with single sign-on"
                  : "Opens only with single sign-on, which is not working. Ask one of its owners."
            }
          >
            {org.sign_in_url && (
              <Button
                size="sm"
                onClick={() => window.location.assign(withNext(org.sign_in_url!, "/"))}
              >
                Sign in
              </Button>
            )}
          </Setting>
        ))}
      </Panel>
    </Section>
  );
}
