#!/usr/bin/env bash
# Starts the product with its models, or only the models, on whatever this machine has. The justfile
# calls it:
#   start.sh up MODELS LANGUAGE ORGANS PHRASES WITHOUT    each is "yes" or empty
#   start.sh models ADDRESS                only the models, for an app at this address
#   start.sh down
set -euo pipefail
cd "$(dirname "$0")/../.."

state=services/ml/.run # what was chosen, and the model server that runs without Docker
port=${OA_MODELS_PORT:-8090}
organs_port=${OA_ORGANS_PORT:-8093}
oldest_driver=580 # of CUDA 13, which the PyTorch in services/ml/uv.lock is built for
mac_or_linux=$(uname -s)

say() { printf '%s\n' "$@" >&2; }
stop() { say "$@"; exit 1; }
has_docker() { docker info > /dev/null 2>&1; }

# Sets card to nvidia, mac or none, or ends with what is missing.
find_card() {
  card=none
  if [ "$mac_or_linux" = Darwin ]; then
    if [ "$(uname -m)" = arm64 ]; then card=mac; fi
    return
  fi
  command -v nvidia-smi > /dev/null || return 0
  local driver
  if ! driver=$(nvidia-smi --query-gpu=driver_version --format=csv,noheader 2>&1); then
    if [[ $driver == *"No devices"* ]]; then return; fi
    stop "The NVIDIA driver of this machine does not answer: $driver" \
      "Repair it, often with a restart. To start without models: just up --no-models"
  fi
  driver=${driver%%$'\n'*}
  if [ "${driver%%.*}" -lt "$oldest_driver" ]; then
    stop "The NVIDIA driver here is $driver, and the models need $oldest_driver or later." \
      "Update it: https://www.nvidia.com/drivers. To start without models: just up --no-models"
  fi
  # Docker knows the card through the runtime of the toolkit, or through CDI in newer versions.
  if has_docker && ! docker info --format '{{json .Runtimes}}' | grep -q nvidia &&
    ! docker info --format '{{json .DiscoveredDevices}}' 2> /dev/null | grep -q nvidia; then
    stop "Docker cannot use the graphics card yet. Install the NVIDIA Container Toolkit, with its" \
      "step for Docker: https://docs.nvidia.com/datacenter/cloud-native/container-toolkit" \
      "To start without models: just up --no-models"
  fi
  card=nvidia
}

# The language model takes its share of the card at the start, so it has to fit.
need_room_for_language() {
  [ "$card" = nvidia ] || stop \
    "--language needs an NVIDIA card with 24 GB or more." \
    "Here, start Ollama (ollama.com) and connect it in OpenAnnotate under Settings, Models."
  has_docker || stop "--language needs Docker. Start it, and try again."
  local memory
  memory=$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits)
  memory=${memory%%$'\n'*}
  if ! [[ $memory =~ ^[0-9]+$ ]]; then
    # The card of a DGX Spark has no memory of its own, and a fifth of the machine's is enough.
    export OA_LANGUAGE_SHARE=${OA_LANGUAGE_SHARE:-0.2}
  elif [ "$memory" -lt 22000 ]; then
    stop "--language needs a card with 24 GB or more, and this one has $((memory / 1000)) GB." \
      "just up --models works without it."
  fi
}

# On a Mac it took 3.3 GB by itself, and 9.5 GB with the detector and the outlines. A model that is
# idle makes room, so a card with 8 GB can do. We have not tried one.
need_room_for_phrases() {
  local memory least=7500 what=card
  case $card in
    nvidia) memory=$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits) ;;
    mac) memory=$(($(sysctl -n hw.memsize) / 1048576)) least=16000 what=Mac ;;
    none) say "Without a graphics card, reading sentences is very slow."; return ;;
  esac
  memory=${memory%%$'\n'*}
  # The card of a DGX Spark has no memory of its own.
  if [[ $memory =~ ^[0-9]+$ ]] && [ "$memory" -lt "$least" ]; then
    stop "--phrases needs a $what with $(((least + 999) / 1000)) GB or more, and this one has $((memory / 1000)) GB." \
      "just up --models works without it."
  fi
}

up() { # MODELS LANGUAGE ORGANS PHRASES WITHOUT
  local models=$1 language=$2 organs=$3 phrases=$4 card image
  local chosen=$state/chosen
  if [ -n "$5" ]; then
    rm -f "$chosen"
    stop_all_beside
    if has_docker; then docker compose --profile models --profile language --profile organs rm --stop --force models language organs; fi
  elif [ -f "$chosen" ]; then # those who chose models once keep them
    if grep -q models "$chosen"; then models=yes; fi
    if grep -q language "$chosen"; then language=yes; fi
    if grep -q organs "$chosen"; then organs=yes; fi
    if grep -q phrases "$chosen"; then phrases=yes; fi
  fi
  if [ -n "$phrases" ]; then models=yes; fi # it is one of them
  if [ -z "$models$language$organs" ]; then
    if has_docker; then exec just _up-docker; else exec just _up-embedded; fi
  fi

  find_card
  if [ -n "$language" ]; then need_room_for_language; fi
  if [ -n "$phrases" ]; then
    need_room_for_phrases
    export OA_ML_PHRASES=${OA_ML_PHRASES:-falcon-perception}
  fi
  mkdir -p "$state"
  echo "${models:+models }${language:+language }${organs:+organs }${phrases:+phrases}" > "$chosen"
  unset OA_ML_KEY # only this machine reaches the model server; one from .env still counts

  if ! has_docker; then
    local hosts
    hosts="localhost,127.0.0.1,$(host_of "${OA_PUBLIC_URL:-}")"
    # Those of another terminal go on when this one ends.
    is_beside models || is_beside organs || trap stop_all_beside EXIT
    if [ -n "$models" ]; then
      beside models 127.0.0.1 "$hosts"
      export OA_MODEL_SERVER=http://127.0.0.1:$port
    fi
    if [ -n "$organs" ]; then
      beside organs 127.0.0.1 "$hosts"
      export OA_ORGAN_SERVER=http://127.0.0.1:$organs_port
    fi
    just _up-embedded
    return
  fi

  # Files and not profiles say what else runs, because profiles that are given here would take the
  # place of those in .env, such as https.
  local files=compose.yaml
  if [ -f compose.override.yaml ]; then files+=:compose.override.yaml; fi
  if [ "$card" = nvidia ]; then files+=:compose.gpu.yaml; fi
  if [ -n "$language" ]; then files+=:infrastructure/models/language.yaml; fi
  if [ -n "$models" ] && [ "$card" = mac ]; then
    files+=:infrastructure/models/beside.yaml
  elif [ -n "$models" ]; then
    files+=:infrastructure/models/here.yaml
  fi
  if [ -n "$organs" ] && [ "$card" = mac ]; then
    files+=:infrastructure/models/organs-beside.yaml
  elif [ -n "$organs" ]; then
    files+=:infrastructure/models/organs.yaml
  fi
  export COMPOSE_FILE=$files
  if [ -n "$models" ] && [ "$card" != mac ]; then get_image models "$card"; fi
  if [ -n "$organs" ] && [ "$card" != mac ]; then get_image organs "$card"; fi
  just _up-docker || { docker compose logs --tail 20 models language organs 2> /dev/null; exit 1; }
  if [ -n "$models$organs" ] && [ "$card" = mac ]; then
    local hosts
    hosts="localhost,$(host_of "$(docker compose exec -T app printenv OA_PUBLIC_URL)")"
    if [ -n "$models" ]; then beside models 127.0.0.1 "$hosts"; fi
    if [ -n "$organs" ]; then beside organs 127.0.0.1 "$hosts"; fi
  fi
  report "$card"
}

report() { # CARD
  case $1 in
    nvidia) say "The models run on the NVIDIA card." ;;
    mac) say "The models run on the graphics card of this Mac, beside Docker. They write to $state." ;;
    none) say "There is no graphics card for the models here, so they run on the processor, which is slow." ;;
  esac
  say "The first start downloads them. Settings, Models shows how far that is."
}

host_of() { # URL
  local rest=${1#*://}
  rest=${rest%%/*}
  printf %s "${rest%%:*}"
}

# A release has the image. One built from this checkout takes its place when there is none.
get_image() { # models|organs CARD
  local image device=cpu from=services/ml
  if [ "$2" = nvidia ]; then device=cuda; fi
  # That for organs reads scans with the SDK, which is outside of services/ml.
  if [ "$1" = organs ]; then from="--file services/ml/organs/Dockerfile ."; fi
  image=$(docker compose config --images "$1")
  # shellcheck disable=SC2086 # these are several words
  docker image inspect "$image" > /dev/null 2>&1 || docker compose pull "$1" ||
    docker build --build-arg "DEVICE=$device" --tag "$image" $from
}

# Runs the model server without Docker, in the background, unless the same one runs already.
beside() { # models|organs LISTEN-ON HOSTS
  command -v uv > /dev/null || stop "The models need uv here: https://docs.astral.sh/uv"
  local want extra=cpu run project=services/ml port=$port variable=OA_MODELS_PORT
  run=$(run_of "$1")
  local serve=("$project/.venv/bin/openannotate-ml" serve)
  if [ "$1" = organs ]; then
    port=$organs_port variable=OA_ORGANS_PORT project=services/ml/organs
    serve=("$project/.venv/bin/uvicorn" organs.server:app --app-dir services/ml)
  else
    command -v ffmpeg > /dev/null || say "Without ffmpeg, models cannot read video and sound: https://ffmpeg.org"
  fi
  want="$2 $3 $port ${OA_ML_KEY:-} ${OA_ML_PHRASES:-} $(grep '^version' services/ml/pyproject.toml)"
  if is_beside "$1" && [ "$(cat "$run/with")" = "$want" ]; then return; fi
  stop_beside "$1"
  if [ "$card" = nvidia ]; then
    extra=cuda
    export OA_ML_DEVICE=${OA_ML_DEVICE:-cuda}
  fi
  (cd "$project" && uv sync --quiet --inexact --no-dev --extra "$extra")
  (umask 077 && mkdir -p "$run" && printf %s "$want" > "$run/with")
  OA_ML_ALLOWED_HOSTS="$3,${OA_ML_ALLOWED_HOSTS:-}" nohup "${serve[@]}" \
    --host "$2" --port "$port" > "$run/log" 2>&1 < /dev/null &
  echo $! > "$run/pid"
  disown # so that bash does not report its end
  for _ in {1..120}; do
    is_beside "$1" || break
    if curl --silent --fail --output /dev/null "http://127.0.0.1:$port/healthz"; then return; fi
    sleep 1
  done
  stop_beside "$1"
  say "The model server did not start. The end of $run/log:"
  tail -n 8 "$run/log" >&2
  if grep -q "address already in use" "$run/log"; then
    say "" "Something else uses port $port. Choose another one: $variable=8091 just up --$1"
  fi
  exit 1
}

# Where a model server beside Docker keeps its number and its log.
run_of() { # models|organs
  if [ "$1" = organs ]; then echo "$state/organs"; else echo "$state"; fi
}

is_beside() { # models|organs
  local pid
  pid=$(run_of "$1")/pid
  [ -f "$pid" ] && kill -0 "$(cat "$pid")" 2> /dev/null
}

stop_all_beside() {
  stop_beside models
  stop_beside organs
}

stop_beside() { # models|organs
  if is_beside "$1"; then
    local pid
    pid=$(cat "$(run_of "$1")/pid")
    kill "$pid"
    for _ in {1..20}; do kill -0 "$pid" 2> /dev/null || break; sleep 0.5; done
  fi
  rm -f "$(run_of "$1")/pid"
}

models() { # ADDRESS
  local address=${1%/} card
  [[ $address =~ ^https?://[^/]+$ ]] || stop \
    "Write the address at which this machine reaches OpenAnnotate, such as http://192.168.1.20:8080"
  local host key
  host=$(host_of "$address")
  (umask 077 && mkdir -p "$state" && { [ -s "$state/key" ] || openssl rand -hex 24 > "$state/key"; })
  key=$(cat "$state/key")
  export OA_ML_KEY=$key
  find_card
  if has_docker && [ "$card" != mac ]; then
    export OA_ML_ALLOWED_HOSTS=$host,${OA_ML_ALLOWED_HOSTS:-}
    COMPOSE_FILE=compose.yaml
    if [ "$card" = nvidia ]; then COMPOSE_FILE+=:compose.gpu.yaml; fi
    export COMPOSE_FILE+=:infrastructure/models/alone.yaml
    get_image models "$card"
    docker compose up --detach --wait models || { docker compose logs --tail 20 models; exit 1; }
  else
    beside models 0.0.0.0 "$host"
  fi
  report "$card"
  cat << LINES

Put these lines into the file .env beside compose.yaml on $host, and run just up there.
If that machine reaches this one under another address, change the first line.

OA_MODEL_SERVER=http://$(own_address "$host"):$port
OA_MODEL_SERVER_KEY=$key
OA_INTERNAL_URL=$address
LINES
  if ! curl --silent --fail --max-time 5 --output /dev/null "$address/healthz"; then
    cat << LINES

This machine does not reach $address yet. If it runs there, it still listens to its own
machine only. In a network that you trust, these lines change that:

OA_BIND=0.0.0.0
FORWARDED_ALLOW_IPS=127.0.0.1
LINES
  fi
}

# The address under which another machine reaches this one.
own_address() { # OTHER-HOST
  local found="" way
  if [ "$mac_or_linux" = Darwin ]; then
    way=$(route -n get "$1" 2> /dev/null | sed -n 's/.*interface: //p')
    if [ -n "$way" ]; then found=$(ipconfig getifaddr "$way" || true); fi
  else
    way=$(getent ahostsv4 "$1" | sed -n '1s/ .*//p')
    if [ -n "$way" ]; then found=$(ip -4 route get "$way" | sed -n 's/.* src \([0-9.]*\).*/\1/p'); fi
  fi
  echo "${found:-$(hostname)}"
}

down() {
  stop_all_beside
  if has_docker; then
    docker compose --profile '*' down
  else
    say "Docker is not running. Without it, OpenAnnotate ends with Ctrl+C where it was started."
  fi
}

"$@"
