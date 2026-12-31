# A public demo

`OA_DEMO_VISITORS` makes an empty installation a demo that is open to everybody. Whoever comes gets a
copy of an invented team's work for three hours, without an account. They label, review and change
it. They cannot add data, reach other computers, send mail or have models compute for long. The
number says how many copies there can be at a time, and
[visits.py](../../services/api/openannotate_server/visits.py) says how it works.

On a server of your own the setting is all it needs. The files here run a demo at Cloudflare, which
only costs something while somebody is there:

| File | Does |
|---|---|
| `Dockerfile` | Puts the invented work into the image of a release, so that a container starts in seconds |
| `pages.py` | Takes the web app and the models for the browser out of the image, because Cloudflare serves files without a container |
| `worker.js` | Starts the one container when somebody opens a copy. It stops when nobody has used it for 15 minutes |
| `wrangler.jsonc` | Has the address of the demo, and what Cloudflare calls its parts |

## Run it

```bash
just demo            # on this computer, at http://localhost:8787
just publish-demo    # at Cloudflare
```

Both need Docker. Publishing also needs an account at Cloudflare with the domain and the Workers Paid
plan, and `npx wrangler login` once. After a release, write its version into `Dockerfile` and publish
again.

## What it costs

In US dollars, with the prices of December 2026 for
[containers](https://developers.cloudflare.com/containers/platform/pricing/) and
[Workers](https://developers.cloudflare.com/workers/platform/pricing/):

| | Costs |
|---|---|
| The plan | 5 a month, with 10 million requests and 1 TB of traffic in it |
| An hour in which somebody is there | 0.03 |
| Somebody there day and night | 25 a month, with the plan |
| The processor busy day and night, which only an attack does | 71 a month, with the plan |

Programs that try every address on the internet start nothing. After 30 GB in a day the demo is
closed until the next one, so traffic stays in the plan. Somebody who looks at everything takes 5 MB.

More than 10 million requests in a month cost 0.45 for each further million. A
[spending limit](https://developers.cloudflare.com/workers/platform/spend-management/) ends that. It
counts for all Workers of the account.
