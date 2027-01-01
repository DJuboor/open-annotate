#!/usr/bin/env bash
# Starts an image the strictest way: no network at all, a read-only file system, no capabilities,
# and no settings. It must bring up its own database, serve the web app, and stop when asked.
#
#   infrastructure/check-image.sh ghcr.io/djuboor/open-annotate:latest
set -euo pipefail

image=${1:?name the image to check}
container=$(docker run --detach --network none --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges "$image")
trap 'docker rm --force --volumes "$container" > /dev/null' EXIT

fail() {
  echo "FAILED: $1" >&2
  docker logs --tail 50 "$container" >&2
  exit 1
}

for _ in $(seq 90); do
  health=$(docker inspect --format '{{.State.Health.Status}}' "$container")
  [ "$health" = healthy ] && break
  [ "$(docker inspect --format '{{.State.Running}}' "$container")" = true ] || fail "it stopped"
  sleep 1
done
[ "$health" = healthy ] || fail "it is not healthy after 90 seconds"

docker exec "$container" python -c '
from urllib.request import urlopen
page = urlopen("http://127.0.0.1:8080/").read().decode()
assert "<html" in page, "the web app is missing"
' || fail "the web app is not served"
docker exec "$container" python -c '
import asyncio
from openannotate_server import model_files
from openannotate_server.alike import embedder
assert not model_files.missing_bytes()
assert len(asyncio.run(embedder.descriptions(["a harbor"]))[0]) == 768
' || fail "the models that come with the app are missing or do not run"
docker exec "$container" sh -c '
  ffmpeg -v error -f lavfi -i testsrc=duration=1:size=320x240:rate=10 -c:v libx264 /tmp/check.mp4 &&
  ffprobe -v error /tmp/check.mp4' || fail "ffmpeg cannot write and read a video"

docker stop --time 40 "$container" > /dev/null
code=$(docker inspect --format '{{.State.ExitCode}}' "$container")
[ "$code" = 0 ] || fail "it ended with code $code instead of 0 when asked to stop"
echo "OK: $image starts read-only without a network, serves the web app, and stops cleanly."
docker image inspect --format 'Size: {{.Size}} bytes' "$image"
