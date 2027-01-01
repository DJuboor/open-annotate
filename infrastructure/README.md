# Running OpenAnnotate

One Python package, or one container image, holds the API, the web app and the worker. Postgres with
pgvector is the only other thing it needs, and the package brings one. Files live in a folder or a
bucket.

| Way | For whom | People at once | Costs | When it stops |
|---|---|---|---|---|
| [Python alone](#python-alone) | You, on your own computer | You | Nothing | Everything stays in `~/openannotate` |
| [Docker Compose](#one-machine) | A team, on one server | [About 60](cost/README.md) on 2 processors | The server, such as [43 USD a month](cost/README.md) | Everything stays in its volumes |
| [A Space of Hugging Face](spaces/README.md) | A team without a server | Not measured | A paid plan there; the smallest hardware is free | **Everything is deleted**, unless you attach a storage bucket |
| [Terraform on AWS](terraform/README.md) | Many people, with nothing to look after | About 130 to 1,600 | [From 158 USD a month](cost/README.md) | Nothing is lost: the data is in RDS and S3 |
| [The Helm chart](helm/README.md) | Who has Kubernetes | Up to your cluster | Your cluster | Nothing is lost: the data is in your Postgres and bucket |

Without internet: [offline.md](offline.md), then Docker Compose or Helm. What it costs on AWS and on
one small server, and how many people can work on it: `just cost`, explained in
[cost](cost/README.md).

## Python alone

```bash
pip install openannotate-server
openannotate-server
```

With Python 3.12 or newer on Linux or a Mac. It listens on your computer only. Video and sound also
need ffmpeg. `OA_DATA_DIR` chooses another folder for the data, and
[config.yaml](../services/api/openannotate_server/config.yaml) has all other settings.

**Upgrade** with `pip install --upgrade openannotate-server`. **Back up** by copying the folder while
it is stopped.

## One machine

```bash
curl -LO https://github.com/DJuboor/open-annotate/releases/latest/download/compose.yaml
docker compose up --detach --wait
```

Then open http://localhost:8080. In a checkout, `just up` does the same, and builds the image when
there is none to download. A machine with 2 processors and 4 GB of memory is enough to start.

It listens on the machine itself only. To let others in, put settings into a file named `.env`
next to `compose.yaml`. [`.env.example`](../.env.example) explains them:

| To | Set |
|---|---|
| Own it before others can reach it | `OA_ADMIN_EMAIL` and `OA_ADMIN_PASSWORD`. Without them, whoever opens the page first creates the account that owns everything |
| Serve HTTPS on your domain | `OA_PUBLIC_URL=https://annotate.example.com` and `COMPOSE_PROFILES=https`. Let's Encrypt gives the certificate, so the name has to lead to this machine from the internet, with ports 80 and 443 open |
| Serve HTTPS under a name that only your network knows | `OA_PUBLIC_URL` with that name, and a proxy of your own with your certificate in front of port 8080 |
| Use another port than 8080 | `OA_PORT=9000` |
| Keep files in S3 | `OA_STORAGE_URL=s3://my-bucket`, `AWS_REGION`, and keys unless the machine has a role |
| Send mail | `OA_SMTP_URL` and `OA_MAIL_SENDER` |
| Use a database of your own | `DATABASE_URL`. Postgres 16 or later with pgvector. An administrator runs `CREATE EXTENSION vector` in that database once. In the password, write `@` as `%40`, `/` as `%2F` and `%` as `%25`. The one in `compose.yaml` then runs unused |
| Suggest labels with models | `COMPOSE_PROFILES=models` and `OA_MODEL_SERVER=http://models:8090`. For an NVIDIA card, also download `compose.gpu.yaml` from the same place, and set `COMPOSE_FILE=compose.yaml:compose.gpu.yaml`. In a checkout, and on a Mac, [`just up --models`](../docs/models.md#start-the-models) does all of it |
| Let the models also understand sentences about pictures | With the models, `OA_ML_PHRASES=falcon-perception`, see [what it needs](../docs/models.md#sentences). In a checkout, and on a Mac, `just up --models --phrases` |
| Outline organs in CT and MR with a model | `COMPOSE_PROFILES=organs` and `OA_ORGAN_SERVER=http://organs:8090`, and for an NVIDIA card the same as above. In a checkout, and on a Mac, [`just up --organs`](../docs/models.md#organs-before-anybody-opens-the-scan) does all of it |

With files in S3, the key or role needs `s3:ListBucket` on the bucket, and `s3:GetObject`,
`s3:PutObject`, `s3:DeleteObject` and `s3:AbortMultipartUpload` on what is in it. Browsers send files
straight to the bucket and load them from there, so uploads wait until its CORS configuration has a
rule for your address:

```json
[{"AllowedOrigins": ["https://annotate.example.com"], "AllowedMethods": ["GET", "HEAD", "PUT"],
  "AllowedHeaders": ["*"], "ExposeHeaders": ["Content-Length", "Content-Range", "ETag"],
  "MaxAgeSeconds": 3600}]
```

`OA_STORAGE_PROXY=true` avoids that by sending files through the app. A store that is not Amazon's
also needs `OA_STORAGE_ENDPOINT`, an address that the server and the browsers reach.

### Move files to a bucket

Files from before stay where they are, and without them pictures are missing. So write the settings
for the bucket into `.env`, and copy the files before you start with them:

```bash
docker compose run --rm app copy-files    # people can go on working
docker compose stop app worker
docker compose run --rm app copy-files    # what came in the meantime
docker compose up --detach --wait
```

Stopped halfway, it goes on where it was when you run it again. When everything is there, make room
with `docker compose run --rm --entrypoint rm app -r /data/files`.

### Back up

[`backup.sh`](backup.sh) writes the database and the files into a folder, and deletes backups after
two weeks. Its first lines say how to run it every night, and cron mails you when it failed. It saves
the database that the app uses, also when that is one of your own, up to Postgres 17.

```bash
curl -O https://raw.githubusercontent.com/DJuboor/open-annotate/main/infrastructure/backup.sh
chmod +x backup.sh
./backup.sh . /srv/backups
```

The file that ends with `-files.tar` contains the key that stored credentials are encrypted with, so
keep it safe. With files in S3 it holds little else. Otherwise it holds every upload each night:
[move them to a bucket](#move-files-to-a-bucket) when that gets too much.

Settings are not in a backup, so keep a copy of `.env` and `compose.yaml` with it. And copy the folder
to another machine: a disk that breaks takes the backups on it along.

### Restore

This puts a backup in the place of everything that is there, also in a new installation:

```bash
backup=/srv/backups/2027-01-31-0300
docker compose stop app worker
docker compose up --detach --wait db
docker compose exec -T db dropdb --username openannotate --if-exists --force openannotate
docker compose exec -T db createdb --username openannotate openannotate
docker compose exec -T db pg_restore --username openannotate --dbname openannotate < $backup-database.dump
docker compose run --rm -T --entrypoint tar app --extract --directory /data < $backup-files.tar
docker compose up --detach --wait
```

With a database of your own, leave out the four lines with `db`. Put the dump into a new, empty
database on your server with `pg_restore --no-owner`, and its address into `DATABASE_URL`.

### Upgrade, and go back

Name a version in `.env`, such as `OA_IMAGE=ghcr.io/djuboor/open-annotate:1.1.0`. To upgrade, make a
backup, write the new number, and run `docker compose up --detach --wait`. The database is brought up
to date when the app starts.

To go back, write the old number again and restore the backup from before the upgrade, because an
older version does not know the newer database. What people did since then is lost.

### When something is wrong

| What you see | What to do |
|---|---|
| It does not start, or the page does not open | `docker compose ps` shows which part is not healthy, and `docker compose logs --tail 100 app db` why |
| The port is already allocated | Another program has it. Set `OA_PORT` |
| The address with `https` does not open | `docker compose logs --tail 100 https` says why there is no certificate. The name has to be public, see above |
| "Background work is not running on this server", or imports and exports wait | `docker compose logs --tail 100 worker`. `docker compose restart worker` starts it again, and the jobs go on |
| Imports and exports stand in line behind each other | `docker compose up --detach --scale worker=3` starts more workers |
| Pages are slow | `docker stats` shows which part is busy. For `app`, raise `OA_WEB_PROCESSES`. For `db`, give it more memory. [`.env.example`](../.env.example) has both under "Larger machines", and [cost](cost/README.md) says how many people a machine carries |
| The models do not start | `docker compose logs --tail 100 models` says why, or `services/ml/.run/log` on a Mac. An NVIDIA card needs driver 580 or later and the NVIDIA Container Toolkit |
| One import or export failed | The page that started it says why. The log of the worker has the details |
| Uploads stay at 0% with files in S3 | The CORS rule of the bucket is missing or has another address, see above |
| Pictures stay gray, or the storage refuses files | `docker compose logs app` says why, such as a wrong key. Correct it in `.env`, and start again |
| Nobody can sign in, or the owner forgot the password | `docker compose exec app openannotate-server reset-link you@example.com` prints a link |
| The disk is full | `docker system df --verbose` shows the volumes. **Settings**, **Storage** in the app shows what takes the space |

Let your monitoring watch `/healthz/jobs`. It answers 200 while everything works, 503 when jobs have
waited for more than ten minutes, which means that no worker runs, and says how many jobs failed in
the last day. It does not answer at all when the app or the database is down.

### A smaller trial

One container that brings its own database, for looking around:

```bash
docker run --publish 127.0.0.1:8080:8080 --volume openannotate:/data ghcr.io/djuboor/open-annotate
```

## What every way of running it has in common

- `openannotate-server up` brings the database up to date and serves the app on port 8080.
  `openannotate-server worker` runs background jobs. `openannotate-server migrate` only updates the
  database.
- `/healthz` answers while the process works, `/readyz` while it reaches the database, and
  `/healthz/jobs` answers 503 when background jobs wait and nobody takes them.
- The file system can be read-only. Only `/data` and `/tmp` are written to.
- Every setting is an environment variable, listed in
  [config.yaml](../services/api/openannotate_server/config.yaml).
- With several machines, all of them need the same `OA_SECRET_KEY` and a bucket.
- Stopping a worker returns its jobs to the queue, where another worker takes them.
- PgBouncer in transaction mode works with `OA_DB_PGBOUNCER=true`.
