# Contributing

You need [uv](https://docs.astral.sh/uv/), [Node.js](https://nodejs.org) 24,
[just](https://just.systems) 1.46 or later, and ffmpeg. Docker is not needed: the tests and the
development server bring their own Postgres.

```bash
just setup   # install everything
just dev     # API and web app with live reload, on http://localhost:5173
just test    # what has to pass: lint, types and tests
```

`just test-e2e` uses the product in a browser, as people do. It needs
`npx playwright install chromium` in `services/web` once. With `OA_E2E_BROWSER=webkit` the same
tests run in the engine of Safari, and with `firefox` in Firefox.

`just` lists the other commands, such as `just format` and faster loops for one part. When a page of
the product looks different, `just pictures` takes the pictures of the documentation again.

The modules that everything else follows are short and say their rules at the top. Read these in
`services/api/openannotate_server` first: `labels.py` (what a label is), `models.py` (the tables),
`access.py` (who may do what), `work.py` (the only code that changes a task) and `queue.py` (jobs).
After a change to `models.py`, `just migration "What changes"` writes the migration for it.

## Changes

- For anything larger than a fix, open an issue first, so that nobody works for nothing.
- One subject per pull request. Say what changes and why.
- Behavior needs a test that fails without your change. Tests act through the API or the browser
  as people with roles do.
- Dependencies, models and their weights need a permissive license: Apache-2.0, MIT, BSD or
  similar. AGPL, GPL and research-only licenses are not possible.
- Changing `infrastructure/` also needs `just test-infra`, with [Helm](https://helm.sh) and
  [Terraform](https://developer.hashicorp.com/terraform) installed.

Your contribution is licensed under [Apache-2.0](LICENSE), like everything else here. Security
problems go [here](SECURITY.md), not into an issue.
