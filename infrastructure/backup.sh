#!/usr/bin/env bash
# Backs up an installation that runs with Docker Compose: the database, and the files in /data.
#
#   ./backup.sh /srv/openannotate /srv/backups     where compose.yaml is, and where backups go
#
# Every night at three, as a line for `crontab -e`. cron mails what this script says, and it only
# says something when a backup failed:
#
#   0 3 * * * /srv/openannotate/backup.sh /srv/openannotate /srv/backups
#
# A backup gets its name when it is complete, so a file with a name can be restored. Backups older
# than KEEP_DAYS (14) are deleted after a new one was made.
set -euo pipefail
umask 077 # the files have the key that opens stored passwords, so only you may read them

installation=${1:?name the folder of compose.yaml}
backups=${2:?name the folder for the backups}
keep=${KEEP_DAYS:-14}

mkdir -p "$backups"
backups=$(cd "$backups" && pwd)
cd "$installation"
unfinished=$(mktemp -d "$backups/.unfinished-XXXXXX")
trap 'rm -rf "$unfinished"' EXIT

# The app knows which database it uses: the one beside it, or yours when DATABASE_URL is set. The
# dump is made with the network and the volumes of the app, so it reaches the same one.
app=$(docker compose ps --quiet app)
postgres=$(docker compose config --images db)
database=$(docker compose exec -T app printenv DATABASE_URL)
docker run --rm --network "container:$app" --volumes-from "$app" "$postgres" \
  pg_dump --format custom "$database" > "$unfinished/database.dump"
# tar ends with 1 when somebody adds a file while it reads, and what it wrote is good. That is judged
# inside, because Docker says 1 as well when the app does not run.
docker compose exec -T app \
  sh -c 'tar --create --directory /data --warning=no-file-changed . || [ $? = 1 ]' \
  > "$unfinished/files.tar"

name=$backups/$(date +%Y-%m-%d-%H%M)
mv "$unfinished/files.tar" "$name-files.tar"
mv "$unfinished/database.dump" "$name-database.dump"
find "$backups" -maxdepth 1 -name '20*-*.*' -mtime +"$keep" -delete
