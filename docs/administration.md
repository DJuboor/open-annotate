# Administration

After reading this you can let people in with the right roles, connect your company's sign-in, send
mail, see who changed what, and delete data for good.

Installing, upgrading, backups and running several machines are described in
[Running OpenAnnotate](../infrastructure/README.md).

## Invite people

1. Open **Members** and choose **Invite people**.
2. Paste **Email addresses**, up to 200 at once. Names around them are ignored.
3. Choose a **Role** and, for annotators and reviewers, the **Projects** they start in. A **Team**
   can be chosen too.

Whoever is a member already, or has an invitation that still works, is left out, so you can paste
the same list again.

Each person gets a link that works for 7 days and only for their address. When the server
[sends mail](#mail), it goes out by itself. Otherwise the links are shown once for you to send.
When the mail server refuses one, **Invited** says so with its answer, and **New link** gives you a
link to send yourself, with the same role and projects; the earlier link stops working. **Withdraw**
stops a link that nobody has used.

You can also invite people while you start a project, at **Who takes part?** They are in it from the
start, and find their work as soon as they accept.

To change what somebody may do, choose another role next to their name. Open tasks that the new role
cannot do go back to the queue, and the page asks before that. When you remove somebody, or they
leave under **Your account**, **Organizations**, their labels stay, their open tasks go back to the
queue, and their personal API keys stop working. When you remove them, you can choose a person who
gets the open tasks instead. In a project that this person cannot work in, they go back to the queue,
and the question says so before.

To tell offices, shifts or suppliers apart, select people in **Members** and choose **Set team**. You
can then filter by team there, add a team to a project by typing its name, and see its hours under
**Reports**. Hours stay with the team somebody was in when they worked, also when they move to
another one or leave. What they did before they were in any counts for the first. Everybody in a team
who gets a new name for it takes its hours along. A team gives no rights.

A key with a role of its own belongs to a program and goes on working when the person who made it
leaves. The question before you remove somebody names such keys and revokes them too, unless you take
the tick away. **Settings**, **API keys** says who made each key and when it was last used, and
**Change** gives a key another role or other projects.

Somebody who can still sign in at [your provider](#single-sign-on) would be let in again. When you
remove them, the app names that provider, so that you can take them out there as well.

## What each role may do

| In the role editor | Right | Owner | Admin | Manager | Reviewer | Annotator | Viewer | Guest |
|---|---|---|---|---|---|---|---|---|
| Label tasks | `task.annotate` | ✓ | ✓ | ✓ | ✓ | ✓ | | |
| Review what others labeled | `task.review` | ✓ | ✓ | ✓ | ✓ | | | |
| Look at all tasks of a project | `project.read` | ✓ | ✓ | ✓ | ✓ | | ✓ | ✓ |
| Open every project | `projects.all` | ✓ | ✓ | ✓ | | | ✓ | |
| Start new projects | `project.create` | ✓ | ✓ | ✓ | | | | |
| Run projects | `project.manage` | ✓ | ✓ | ✓ | | | | |
| See quality and how much everybody did | `analytics.read` | ✓ | ✓ | ✓ | | | ✓ | |
| Look at datasets and their files | `data.read` | ✓ | ✓ | ✓ | | | ✓ | |
| Add, change and delete data | `data.write` | ✓ | ✓ | ✓ | | | | |
| Create and change label schemas | `ontology.write` | ✓ | ✓ | ✓ | | | | |
| Export labels | `labels.export` | ✓ | ✓ | ✓ | | | | |
| Invite and remove people, and give them roles | `members.manage` | ✓ | ✓ | | | | | |
| Create API keys for programs | `keys.manage` | ✓ | ✓ | | | | | |
| Connect storage, models and webhooks | `integrations.manage` | ✓ | ✓ | | | | | |
| Read the audit log | `audit.read` | ✓ | ✓ | | | | | |
| Set up single sign-on, rename or delete the organization | `org.manage` | ✓ | | | | | | |

- **Projects:** without "Open every project", people see only projects they were added to.
  Annotators see only the tasks they work on.
- **A customer** who follows one project gets the role **Guest** and that project in the invitation.
  They see how far it is and every item with its labels, and can comment. They see no other project,
  and not who labeled, also not in comments. **Members** shows them only who may open every project.
  To let them download the labels too, make a role of your own with "Look at all tasks of a project"
  and "Export labels". The files then say who labeled.
- **Another role in one project:** add somebody to a project with a role for that project. It
  replaces their usual one there and changes nothing elsewhere. It has no effect on people who may
  open every project.
- **Your own roles:** under **Settings**, **Roles**, choose **New role** and tick the rights it
  should have. **Compare** shows roles side by side. Before a change is saved, the page says what
  the people with the role gain and lose. A role that somebody still has cannot be deleted.
- Nobody can give a role that allows more than their own. So a lead who should manage annotators
  also needs the right to label. Only owners make owners, and the last owner cannot leave.

## Passwords and two-step sign-in

Passwords have at least 10 characters. After 10 wrong ones for an account it is closed for the rest
of 15 minutes. People stay signed in for 14 days, or as long as `OA_SESSION_DAYS` says.

Under **Your account**, everybody can turn on **Two-step sign-in** with an authenticator app, and
see and end the places where they are signed in. They get ten recovery codes, each good for one
sign-in, and see there how many are left. For new ones, turn it off and on again. Turning it on signs
them out everywhere else. **Members** shows who has it.

An owner can make it a rule for the organization under **Settings**, **Sign-in**. Then a password
opens the organization only for people who have it on. The others are shown how to set it up, and
get in as soon as they have. People who come through single sign-on are not asked: your provider
does that. API keys keep working.

| Somebody | Do |
|---|---|
| forgot their password | With mail, they choose **Forgot your password?** Without it, choose **Copy a link for a new password** in the menu beside their name in **Members**, and send them the link, which works once within an hour. Two-step sign-in stays on |
| lost their phone, but has a recovery code | They enter it in place of the six digits |
| lost both | Open them in **Members** and choose **Turn off two-step sign-in…** They then sign in with only the password, and set it up again |
| has a new address | They choose **Your account**, **Change address**, and open the link that goes to the new one within an hour. Without mail, run `openannotate-server change-email OLD NEW` |

For somebody who also belongs to another organization, or whose role allows more than yours, both can
only be done on the server: `openannotate-server reset-link EMAIL` prints a link for a new password,
and `openannotate-server turn-off-mfa EMAIL` turns two-step sign-in off. The account of
`OA_ADMIN_EMAIL` gets its link there too. For a link made in **Members**, the audit log says who
made it for whom.

## Single sign-on

People sign in with their company account, through OpenID Connect or SAML 2.0. Only owners set this
up. Set `OA_PUBLIC_URL` to the address people really use first, because the provider is given
addresses made from it.

1. Open **Settings**, **Sign-in**, **Set up single sign-on**. Choose your provider and a protocol.
   OpenID Connect is the simpler one.
2. The next page lists what to enter at the provider, with the addresses to copy, and has fields for
   what the provider gives you.
3. Enter the **Email domains** of your people. Addresses of other domains are refused. Choose the
   **Role for new people**: whoever was not invited starts with it.
4. Choose **Save and test**. You sign in at the provider once; nobody is let in and nothing changes.
   If it fails, the page says why and what to do. If the provider itself shows an error and does not
   send you back, the redirect URI there is not the one of step 2. **Test** repeats it when nothing
   has changed.
5. Choose **Turn it on**. Passwords keep working next to it. Whoever enters an address of your
   domains on the sign-in page is offered single sign-on first. The page also shows a **Direct link**
   to the provider, for a bookmark or your intranet.

One exception: when somebody becomes a member through the provider with an account that already had
a password, that password does not open the organization. A new one, set with a link from **Forgot
your password?**, does. The old one may have been chosen by somebody who saw their invitation.

### Microsoft Entra ID, with OpenID Connect

These steps follow Microsoft's documentation of December 2026 for [registering an
app](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app), [its
redirect URI](https://learn.microsoft.com/en-us/entra/identity-platform/how-to-add-redirect-uri) and
[its secret](https://learn.microsoft.com/en-us/entra/identity-platform/how-to-add-credentials). They
have not been tried with a real Entra ID account.

1. In the Microsoft Entra admin center, open **Entra ID**, **App registrations**, **New
   registration**. Under **Supported account types** choose **Single tenant only**, then
   **Register**.
2. From the **Overview**, copy the **Application (client) ID** and the **Directory (tenant) ID**.
3. Under **Manage**, **Authentication**, choose **Add Redirect URI**, then **Web**. Enter the
   **Redirect URI** that OpenAnnotate shows in step 1 of its page, and choose **Configure**.
4. Under **Certificates & secrets**, **Client secrets**, choose **New client secret** and copy its
   **Value**. Note when it expires, at most two years later: nobody can sign in after that until you
   enter a new one.
5. In OpenAnnotate, paste the tenant ID as the issuer; it becomes
   `https://login.microsoftonline.com/TENANT/v2.0`. Enter the client ID and the secret, then test.

For Okta, the steps are in [Okta's
documentation](https://help.okta.com/en-us/content/topics/apps/apps_app_integration_wizard_oidc.htm):
create a **Web Application**, enter the redirect URI under **Sign-in redirect URIs**, and use
`https://YOUR-COMPANY.okta.com` as the issuer. Google signs in anybody, so it needs your domains.
Neither has been tried with a real account.

### With SAML

The provider needs the **ACS URL** and the **Entity ID** that the page shows. It has to send a
persistent `NameID` and an attribute named `email`, sign with SHA-256, and not encrypt. For the way
back, paste the address of its metadata or the XML.

### Require it

Turn on **Require single sign-on** in **Settings**, **Sign-in**. A password then no longer opens the
organization, except for owners, so that somebody gets in when the provider fails. At least one
owner needs a password. While this is on, the last provider can be neither turned off nor removed.

It can be turned on once somebody got through with a provider and its present settings, in a test or
to sign in. Changing the provider's address, ID, certificate or secret asks for a new test.

- API keys keep working.
- Somebody you remove at the provider stays signed in here until their session ends. Remove them
  under **Members** as well, which ends their access at once.
- Not possible: creating and removing accounts from the provider (SCIM), signing out everywhere at
  once, encrypted SAML assertions.

## Mail

Without mail everything works; invitations and password links are then copied by hand. To send them,
set these and start the server again:

```bash
OA_SMTP_URL=smtp://user:password@mail.example.com:587
OA_MAIL_SENDER="OpenAnnotate <labels@example.com>"
```

Write special characters in the password as `%23` and so on. `smtps://` with port 465 is encrypted
from the start. `smtp://` switches to encryption when the server offers it, and never sends a
password without. Then try it: `openannotate-server test-mail you@example.com` prints what the mail
server answered.

## Storage

Files that people upload go to the folder of the server, or to the bucket in `OA_STORAGE_URL`. That
is set once for the whole server, and files that are there already
[can be moved](../infrastructure/README.md#move-files-to-a-bucket).

An organization can also label files that stay in its own bucket: **Settings**, **Storage**,
**Connect a bucket**, for Amazon S3, S3-compatible stores, Google Cloud Storage and Azure. The steps
show the smallest policy to give it, and check at the end whether the server and your browser can
read. OpenAnnotate only reads there. [Data and labels](data.md) has the rules a bucket needs.

The list shows whether each bucket works, and when that was last checked: once a day for buckets that
datasets read from, and again when an import cannot read one.

**What takes room** on the same page adds up the files that are stored here: datasets, exports and
the rest, the biggest first, and how much of the disk is free. Each row leads to where it can be
deleted. An export stays until somebody deletes it on the export page of its project.

Delete nothing by hand in the data folder of the server: the database refers to the files in `files`,
and without `secret_key` stored passwords and keys cannot be read any more. Only `models` and `names`
are downloaded or made again when they are gone.

## Models for everybody

Settings of the server name models that belong to the installation. Every organization has them, also
one that is made later, and nobody types an address:

| Setting | Names |
|---|---|
| `OA_MODEL_SERVER` | The [model server](models.md#run-the-model-server), such as `http://models:8090` |
| `OA_MODEL_SERVER_KEY` | Its key, the same as `OA_ML_KEY` there |
| `OA_ORGAN_SERVER` | The server that [outlines organs](models.md#organs-before-anybody-opens-the-scan), with the same key |
| `OA_LANGUAGE_MODEL` | A server with the OpenAI chat API that needs no key and has one model, such as `http://language:8000/v1` |

`just up --models`, the Helm chart and Terraform [set them](models.md#start-the-models). The server asks
these models every minute until they answer, and then every hour. **Settings**, **Models** shows on
what the model server runs, and how far its downloads are.

An administrator can disconnect one of them for an organization, and it stays away there. To have it
back, connect its address on the same page. A model that somebody connected already stays as it
is, and gets the key if it had none.

## Audit log

**Settings**, **Audit log** shows every change to people, access, projects and data, every sign-in,
and every download of labels, of the report about people and of this log, with who, when and from
which address. Who only looked at a page or an item is not recorded. What somebody did several times
in a row is one line that opens. Filter by person, project, kind and period, and **Download** what the
filters show as CSV or as JSON lines. The settings of a project lead to its entries. For somebody who
left, open an entry of theirs and choose **Everything by** and their name. Nobody can edit or delete
entries. They are kept as long as the organization exists. Only [forgetting a
person](#forget-a-person) changes them: it takes the name and address out.

To collect it with other software, use a key with the role **Admin** and ask for what is new:

```bash
curl --header "Authorization: Bearer $OPENANNOTATE_API_KEY" \
  "$OPENANNOTATE_URL/api/v1/orgs/ORG/audit.jsonl?since=2026-12-01T00:00:00Z"
```

A wrong password or a wrong code is in the log too, for accounts that exist, and so is a single
sign-on that was refused, with the reason. At most 100 of those are kept per hour and provider.

## Delete for good

| What | Where | What goes | What stays |
|---|---|---|---|
| A project | Its **Settings** | Tasks, labels, exports. Its datasets when you tick that, if no other project uses them | Its datasets otherwise |
| The samples | **Projects**, **Delete all** | Their projects, data and label schemas | What another project uses |
| A dataset | Its **Settings** | Items, uploaded files, and their labels in every project | Files in your own bucket |
| An organization | **Settings**, **General**, **Delete…** | Everything in it, the audit log too | The accounts of its people |

It disappears at once. A background job then removes the rows and files, which can take a while for
large ones. It cannot be undone, and only your backups still have it. To put a project away and keep
it, archive it instead.

Removing somebody from an organization ends their access, while their name and address stay with what
they did. To shut an account out of the whole server, run `openannotate-server disable-account EMAIL`
after that. Then it can neither sign in, also not through a provider, nor create an organization.

### Forget a person

```bash
openannotate-server forget-person kim@example.com
```

It prints what will happen, and asks for the address again before it does it; `--yes` skips that.
The name and the address become "Former member" with a number everywhere on this server, in the
audit log too, which also drops the network addresses that this person used. Password, sessions,
connected sign-ins, open invitations and memberships go, and so do all API keys that this person
made, also those for programs. Labels, comments and the numbers in reports stay. It cannot be
undone.

What it does not reach: text that people wrote themselves, such as a name in a comment or in the name
of a project, what is in your data, files that were exported or downloaded before, and backups. If
somebody signs in with single sign-on, remove them at the provider first, or they come back as a new
person. The only owner of an organization cannot be forgotten before somebody else is an owner.

## Several organizations

One server can hold several organizations. People, projects, data, roles, keys and sign-in are
separate, and one account can belong to several. Create one with **New organization** in the menu at
the top left; whoever does becomes its owner. Everybody who signed in with a password can do that,
and no role stands above the organizations.

If the organizations do not trust each other, set `OA_ALLOW_PRIVATE_URLS=false`, so that nobody can
have the server send requests into your network.

## Commands of the server

Run them on the machine of the server, with the same settings. The server can stay on. With Docker
Compose, put `docker compose exec app` in front.

| `openannotate-server` … | Does |
|---|---|
| `up` | Brings the database up to date and starts the app, with the background jobs in a process next to it. Without a command, this is what happens. `--port`, `--host`, `--workers`, `--no-browser` |
| `worker` | Runs background jobs only |
| `migrate` | Brings the database up to date and ends |
| `reset-link EMAIL` | Prints a link for a new password |
| `turn-off-mfa EMAIL` | Turns off two-step sign-in for one account |
| `change-email OLD NEW` | Changes the address that somebody signs in with |
| `disable-account EMAIL` | Keeps an account from signing in, also through single sign-on |
| `enable-account EMAIL` | Lets it sign in again |
| `forget-person EMAIL` | Takes the name and address of somebody out of everything, after asking. [What goes and what stays](#forget-a-person) |
| `test-mail EMAIL` | Sends a mail and says what came of it |
| `demo` | Fills an empty installation with invented people and work, to look around |
| `fetch-models` | Downloads the models that are missing: for selecting with a click, finding the rest, following in videos and finding by meaning. `up` does it by itself, unless `OA_FETCH_MODELS=false` |
| `openapi` | Prints the description of the API |

All settings, with what they do, are in
[config.yaml](../services/api/openannotate_server/config.yaml).
