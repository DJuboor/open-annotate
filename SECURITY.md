# Security

## Reporting a problem

Report it privately through GitHub: **Security → Report a vulnerability**, or
[this form](https://github.com/DJuboor/open-annotate/security/advisories/new). Please do not open
a public issue. Say what an attacker can do, and how to reproduce it with the version that
`/healthz` shows. You are credited in the release notes unless you prefer not to be.

## Supported versions

Fixes go into the latest release. There are no separate maintenance branches.

## Running it safely

- Serve it over HTTPS. `compose.yaml` listens on the machine itself only, until you change that.
- Open it yourself first: the first visitor creates the administrator's account. Setting
  `OA_ADMIN_EMAIL` and `OA_ADMIN_PASSWORD` closes that window.
- Back up `OA_SECRET_KEY`, or the `secret_key` file in the data folder, apart from the database. It
  encrypts stored credentials and signs links.
- Set `OA_ALLOW_PRIVATE_URLS=false` when people you do not trust can create webhooks or model
  connections. Otherwise they can make the server send requests into your network. The metadata
  services of clouds are always blocked.
- Leave `OA_AMBIENT_CREDENTIALS` off when several organizations share an installation.
- Keep the containers as they are: the app runs as a user without rights (10001), with a file system
  that it cannot change except for `/data` and `/tmp`, and without any of the capabilities of Linux.

## What leaves your network

Nothing that you did not set up. OpenAnnotate counts nobody, reports nothing and looks for no
updates, and the pages load everything from your installation. It asks other hosts only for this:

| What | Where it goes | How to turn it off |
|---|---|---|
| Models for finding items and objects, once, when it was installed with `pip`. The Docker image has them inside | huggingface.co | `OA_FETCH_MODELS=false` |
| Items that a model is asked about | The address of the model that an administrator connected | Connect none, or one of your own |
| Mail, webhooks, sign-in, files and the certificate for HTTPS | Your mail server, the addresses of the webhooks, your identity provider, your bucket and Let's Encrypt | They are off until you set them up |
| A dataset from the Hugging Face Hub, or files that a list links to | The address that somebody gave | They are off until somebody gives one. A firewall ends it for everybody |

Labels, accounts and the audit log stay in your database, and files in the data folder or your bucket.
The app does not encrypt files itself: turn on encryption for the disk or the bucket.
