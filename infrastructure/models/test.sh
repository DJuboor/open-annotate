#!/usr/bin/env bash
# Runs `just up`, `just models` and `just down` as they would run on many kinds of machines, with
# stand-ins for Docker, the NVIDIA card and uv. Nothing is started or downloaded.
set -euo pipefail
cd "$(dirname "$0")/../.."

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin" "$work/here/services/ml" "$work/here/infrastructure"
cp justfile compose.yaml compose.gpu.yaml "$work/here"
cp -R infrastructure/models "$work/here/infrastructure"
cp services/ml/pyproject.toml "$work/here/services/ml"
mkdir "$work/here/services/ml/organs"
failed=0

stand_in() { # NAME, and what it does on standard input
  { echo '#!/usr/bin/env bash'; cat; } > "$work/bin/$1"
  chmod +x "$work/bin/$1"
}
stand_in uname << 'END'
if [ "${1:-}" = -m ]; then echo "$ARCH"; else echo "$SYSTEM"; fi
END
stand_in docker << 'END'
case "$*" in
  info) [ -n "$DOCKER" ]; exit ;;
  "info --format {{json .Runtimes}}") echo "{\"runc\":{}${TOOLKIT:+,\"nvidia\":{\}}}" ;;
  "info --format"*) echo '[]' ;;
  *"config --images models") echo models-image ;;
  *"config --images organs") echo organs-image ;;
  *printenv*) echo http://annotate.local:8080 ;;
  *) echo "docker $* | files=${COMPOSE_FILE:-} profiles=${COMPOSE_PROFILES-unset} share=${OA_LANGUAGE_SHARE:-} hosts=${OA_ML_ALLOWED_HOSTS:-} phrases=${OA_ML_PHRASES:-}" ;;
esac
case "$*" in "image inspect "*-image | "compose pull "*) [ -z "${NO_IMAGE:-}" ] ;; esac
END
stand_in nvidia-smi << 'END'
if [ "$DRIVER" = broken ]; then echo "NVIDIA-SMI has failed"; exit 9; fi
if [ "$DRIVER" = no-card ]; then echo "No devices were found"; exit 6; fi
case "$*" in *driver_version*) echo "$DRIVER"; echo "$DRIVER" ;; *) echo "$MEMORY"; echo "$MEMORY" ;; esac
END
stand_in sysctl <<< 'echo $((MEMORY * 1048576))'
stand_in uv << 'END'
echo "uv $*"
mkdir -p .venv/bin
printf '#!/usr/bin/env bash\necho "serve $* device=${OA_ML_DEVICE:-} hosts=$OA_ML_ALLOWED_HOSTS key=${OA_ML_KEY:+set} phrases=${OA_ML_PHRASES:-}" >> "$LOG"\nexec sleep 60\n' > .venv/bin/openannotate-ml
chmod +x .venv/bin/openannotate-ml
cp .venv/bin/openannotate-ml .venv/bin/uvicorn
END
stand_in curl << 'END'
[[ "$*" != *:8080/healthz* ]] || [ -n "${REACHED:-}" ]
END
for name in ffmpeg route ipconfig getent ip; do stand_in $name <<< ':'; done
# The one without Docker builds the web app and stays in front, which is not what is tried here.
real=$(command -v just)
stand_in just << END
if [ "\$1" = _up-embedded ]; then
  echo "embedded server=\${OA_MODEL_SERVER:-} organs=\${OA_ORGAN_SERVER:-}"
else exec "$real" "\$@"; fi
END

# on MACHINE: the machine that the next calls run on. It has never seen OpenAnnotate.
on() {
  forget
  machine=$1
  DOCKER=yes SYSTEM=Linux ARCH=x86_64 DRIVER=580.95.05 MEMORY=24564 TOOLKIT=yes
  case $1 in
    nvidia) ;;
    nvidia-16) MEMORY=16376 ;;
    nvidia-4) MEMORY=4096 ;;
    nvidia-old) DRIVER=575.64.03 ;;
    nvidia-broken) DRIVER=broken ;;
    nvidia-no-toolkit) TOOLKIT='' ;;
    spark) ARCH=aarch64 MEMORY='[N/A]' ;;
    mac) SYSTEM=Darwin ARCH=arm64 ;;
    mac-8) SYSTEM=Darwin ARCH=arm64 MEMORY=8192 ;;
    mac-no-docker) SYSTEM=Darwin ARCH=arm64 DOCKER='' ;;
    nvidia-no-docker) DOCKER='' TOOLKIT='' ;;
    processor) DRIVER=no-card ;;
  esac
  export DOCKER SYSTEM ARCH DRIVER MEMORY TOOLKIT
}

forget() {
  local pid
  for pid in "$work/here/services/ml/.run/pid" "$work/here/services/ml/.run/organs/pid"; do
    if [ -f "$pid" ]; then kill "$(cat "$pid")" 2> /dev/null || true; fi
  done
  rm -rf "$work/here/services/ml/.run"
}
trap 'forget; rm -rf "$work"' EXIT

# gives CODE ARGUMENTS -- PATTERN...: just ends like this and prints every pattern, but no !PATTERN.
gives() {
  local code=$1 arguments=() out got=0
  shift
  while [ "$1" != -- ]; do arguments+=("$1"); shift; done
  shift
  : > "$work/log"
  out=$(cd "$work/here" && LOG=$work/log PATH=$work/bin:$PATH just "${arguments[@]}" 2>&1) || got=$?
  sleep 0.2 # what runs in the background writes its line
  out+=$'\n'$(cat "$work/log")
  if [ "$got" != "$code" ]; then wrong "ends with $got" "$out"; fi
  for pattern in "$@"; do
    if [[ $pattern == !* ]]; then
      if grep -qE -- "${pattern#!}" <<< "$out"; then wrong "has ${pattern#!}" "$out"; fi
    elif ! grep -qE -- "$pattern" <<< "$out"; then wrong "lacks $pattern" "$out"; fi
  done
}
wrong() { echo "FAILED $machine, just ${arguments[*]}: $1"; echo "$2"; failed=1; }

here='infrastructure/models/here.yaml' organs='infrastructure/models/organs.yaml' language='infrastructure/models/language.yaml' started='compose up --detach --wait'
unset COMPOSE_PROFILES COMPOSE_FILE OA_ML_KEY OA_ML_ALLOWED_HOSTS OA_LANGUAGE_SHARE OA_MODELS_PORT OA_ML_PHRASES OA_PUBLIC_URL

on nvidia
gives 0 up -- "$started \| files= profiles=unset" '!nvidia' '!models'
gives 0 up --models -- "$started \| files=compose.yaml:compose.gpu.yaml:$here profiles=unset" 'on the NVIDIA card'
gives 0 up -- "files=compose.yaml:compose.gpu.yaml:$here "
gives 0 up --language -- "files=compose.yaml:compose.gpu.yaml:$language:$here "
gives 0 down -- "compose --profile \* down"
gives 0 up -- "$language:$here "
gives 0 up --organs -- "files=compose.yaml:compose.gpu.yaml:$language:$here:$organs "
gives 0 up --no-models -- 'rm --stop --force models language organs' "$started \| files= "
gives 0 up -- "$started \| files= "
touch "$work/here/compose.override.yaml"
gives 0 up --models --language -- "files=compose.yaml:compose.override.yaml:compose.gpu.yaml:$language:$here "
rm "$work/here/compose.override.yaml"
NO_IMAGE=yes gives 0 up --models -- 'build --build-arg DEVICE=cuda --tag models-image services/ml'
gives 0 models --for http://192.168.1.20:8080 -- 'up --detach --wait models \| files=compose.yaml:compose.gpu.yaml:infrastructure/models/alone.yaml' \
  'hosts=192.168.1.20,' '^OA_MODEL_SERVER=http://.+:8090$' '^OA_MODEL_SERVER_KEY=[0-9a-f]{48}$' \
  '^OA_INTERNAL_URL=http://192.168.1.20:8080$' 'OA_BIND=0.0.0.0'
REACHED=yes gives 0 models --for http://192.168.1.20:8080/ -- '!OA_BIND' '^OA_INTERNAL_URL=http://192.168.1.20:8080$'
gives 1 models --for 192.168.1.20 -- 'Write the address' '!docker compose'

on nvidia
gives 0 up --phrases -- "files=compose.yaml:compose.gpu.yaml:$here .*phrases=falcon-perception"
gives 0 up -- "$here .*phrases=falcon-perception"
gives 0 up --no-models -- '!phrases=falcon'
on nvidia-4
gives 1 up --models --phrases -- 'a card with 8 GB or more, and this one has 4 GB' "!$started"
gives 0 up --models -- "$here " '!phrases=falcon'

on nvidia-old
gives 1 up --models -- 'driver here is 575.64.03' '580 or later' "!$started"
gives 0 up -- "$started \| files= "
on nvidia-broken
gives 1 up --models -- 'does not answer' "!$started"
on nvidia-no-toolkit
gives 1 up --models -- 'NVIDIA Container Toolkit' "!$started"
on nvidia-16
gives 1 up --models --language -- 'this one has 16 GB' "!$started"
gives 0 up -- "$started \| files= "
on spark
gives 0 up --models --language -- "$language:$here .*share=0.2"
gives 0 up --phrases -- "$here .*phrases=falcon-perception"
on processor
gives 0 up --phrases -- 'takes minutes for each picture' "$here .*phrases=falcon-perception"
on processor
gives 0 up --models -- "files=compose.yaml:$here " 'on the processor, which is slow'
gives 1 up --language -- 'start Ollama' "!$started"
NO_IMAGE=yes gives 0 up --models -- 'build --build-arg DEVICE=cpu'
NO_IMAGE=yes gives 0 up --organs -- 'build .*DEVICE=cpu --tag organs-image --file services/ml/organs/Dockerfile \. '

on mac
gives 0 up --models -- 'files=compose.yaml:infrastructure/models/beside.yaml ' 'uv sync .*--extra cpu' \
  'serve serve --host 127.0.0.1 --port 8090 device= hosts=localhost,annotate.local, key= phrases=$' 'graphics card of this Mac'
gives 0 up -- 'beside.yaml' '!uv sync' '!serve serve'
OA_MODELS_PORT=8123 gives 0 up -- 'serve serve .*--port 8123'
gives 1 up --language -- 'start Ollama'
gives 0 up --organs -- 'models/beside.yaml:infrastructure/models/organs-beside.yaml ' \
  'serve organs.server:app .*--host 127.0.0.1 --port 8093 device= hosts=localhost,annotate.local, '
gives 0 down -- 'compose --profile \* down'
if pgrep -f "$work/here" > /dev/null; then echo "FAILED mac: just down leaves the models running"; failed=1; fi
gives 0 models --for http://192.168.1.20:8080 -- 'serve serve --host 0.0.0.0 --port 8090 device= hosts=192.168.1.20, key=set' '!docker compose'

on mac-8
gives 1 up --models --phrases -- 'a Mac with 16 GB or more, and this one has 8 GB' '!uv sync'
on mac
gives 0 up --models -- 'serve serve .*phrases=$'
gives 0 up --phrases -- 'serve serve .*phrases=falcon-perception' # the one that runs is started again
gives 0 up -- '!serve serve'

on mac-no-docker
gives 0 up -- '^embedded server= organs=$' '!uv sync'
gives 0 up --organs -- '^embedded server= organs=http://127.0.0.1:8093$' 'serve organs.server:app' '!serve serve'
gives 0 up --models -- '^embedded server=http://127.0.0.1:8090 organs=http' 'hosts=localhost,127.0.0.1,'
if [ -f "$work/here/services/ml/.run/pid" ]; then echo "FAILED mac-no-docker: the models outlive the product"; failed=1; fi
gives 0 down -- 'Docker is not running'
on nvidia-no-docker
gives 0 up --models -- 'uv sync .*--extra cuda' 'serve serve .* device=cuda'
gives 1 up --language -- 'needs Docker'

# What Docker makes of the files. This starts nothing either.
if command -v docker > /dev/null; then
  runs() { # SERVICES FILES...: these services run
    local want=$1 files=() out
    shift
    for file in "$@"; do files+=(--file "$file"); done
    out=$(cd "$work/here" && COMPOSE_PROFILES=https OA_ML_KEY=x docker compose "${files[@]}" config --services | sort | xargs)
    if [ "$out" != "$want" ]; then echo "FAILED $*: runs $out"; failed=1; fi
  }
  runs "app db https worker" compose.yaml
  runs "app db https models worker" compose.yaml compose.gpu.yaml $here
  runs "app db https language models worker" compose.yaml compose.gpu.yaml $language $here
  runs "app db https worker" compose.yaml infrastructure/models/beside.yaml
  runs "app db https models worker" compose.yaml compose.gpu.yaml infrastructure/models/alone.yaml
  runs "app db https organs worker" compose.yaml compose.gpu.yaml $organs
  runs "app db https worker" compose.yaml infrastructure/models/organs-beside.yaml
fi

[ "$failed" = 0 ] && echo "The product and its models start as expected."
exit "$failed"
