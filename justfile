# OpenAnnotate. `just` lists the commands.

set shell := ["bash", "-euo", "pipefail", "-c"]
api := "services/api"
web := "services/web"
ml := "services/ml"
scripts := "../web ../../bench ../../infrastructure"
image := env("OA_IMAGE", "ghcr.io/djuboor/open-annotate:latest")

[private]
default:
    @just --list --unsorted

# Install everything needed for development
setup:
    cd {{api}} && uv sync
    cd {{web}} && npm ci

# Run the API and the web app with live reload, no Docker needed
dev:
    trap 'kill 0' EXIT; \
    (cd {{api}} && OA_DATA_DIR=./data OA_PUBLIC_URL=http://localhost:5173 uv run openannotate-server up --reload --port 8080) & \
    (cd {{web}} && npm run dev) & \
    wait

# Start the product. OA_PORT chooses another port than 8080. Works without Docker as well
up:
    @if docker info > /dev/null 2>&1; then just _up-docker; else just _up-embedded; fi

[private]
_up-docker:
    docker image inspect {{image}} > /dev/null 2>&1 || docker compose pull app || just image
    docker compose up --detach --wait
    @docker compose exec app sh -c 'printf "\n  OpenAnnotate is at %s\n  Stop it with: just down\n\n" "$OA_PUBLIC_URL"'

[private]
_up-embedded:
    @echo "Docker is not running, so this runs with uv and Node.js, and with a database of its own."
    @command -v uv npm > /dev/null || { echo "Start Docker, or install uv (docs.astral.sh/uv) and Node.js 24 (nodejs.org)."; exit 1; }
    @just build-web
    @cd {{api}} && OA_DATA_DIR=./data uv run --quiet openannotate-server up

# Stop the product. Its data stays; `docker compose down --volumes` deletes it
down:
    docker compose down

# Follow the logs of the running product
logs *args:
    docker compose logs --follow --tail 100 {{args}}

# Build the container image from this checkout
image:
    docker build --tag {{image}} .

# Check that the image starts read-only, without internet, and stops cleanly
check-image:
    infrastructure/check-image.sh {{image}}

# Build the web app into the Python package, which serves it, unless nothing changed
build-web:
    #!/usr/bin/env bash
    set -euo pipefail
    built={{api}}/openannotate_server/web
    parts=$(printf '{{web}}/%s ' src public index.html package.json package-lock.json vite.config.ts)
    if [ -f $built/index.html ] && [ -z "$(find $parts -type f -newer $built/index.html -print -quit)" ]; then exit; fi
    echo "Building the web app"
    cd {{web}}
    [ node_modules/.package-lock.json -nt package-lock.json ] || npm ci --no-audit --no-fund --loglevel error
    npm run --silent build -- --logLevel warn
    cd - > /dev/null
    # The models in there are downloaded and do not belong to the build.
    mkdir -p $built && find $built -mindepth 1 -maxdepth 1 ! -name models -exec rm -rf {} +
    cp -R {{web}}/dist/. $built

# Take the pictures of the documentation and the public site again, or some: just pictures map
pictures *names: build-web
    cd {{web}} && node pictures.mjs {{names}}

# The public site while you work on it, at http://localhost:5200, and its demo at /demo.html
site: _site-files
    cd {{web}} && npx vite --config vite.site.config.ts --port 5200

# The public site as files in services/web/dist-site, for any host. Say where it will be:
# just build-site https://example.org
build-site address="https://openannotate.org": _site-files
    cd {{web}} && OA_SITE_URL={{address}} npx vite build --config vite.site.config.ts

# Go through the demo on the public site like a person. Needs just build-site before
test-site *args:
    cd {{web}} && npx playwright test --config playwright.site.config.ts {{args}}

# Put the public site on openannotate.org (Cloudflare Pages). Needs `npx wrangler login` once
publish-site: build-site test-site
    cd {{web}} && npx --yes wrangler@4 pages deploy dist-site --project-name openannotate --branch main --commit-dirty=true

# The public demo as Cloudflare runs it, on this computer at http://localhost:8787. Needs Docker
demo: _demo-pages
    cd infrastructure/demo && npx --yes wrangler@4 dev

# Put the public demo on demo.openannotate.org (Cloudflare Containers, which cost money). Needs Docker
publish-demo: _demo-pages
    cd infrastructure/demo && npx --yes wrangler@4 deploy

# What Cloudflare serves of the demo without a container
_demo-pages:
    rm -rf infrastructure/demo/pages
    docker build --quiet --target pages --output infrastructure/demo/pages infrastructure/demo

# Samples, the model and prices for the public site, and what its demo answers from
_site-files:
    cd {{api}} && uv run python ../web/site-samples.py
    cd {{web}} && node record-demo.mjs

# Check the Helm chart, the Terraform and the cost model. Needs helm and terraform
test-infra:
    infrastructure/helm/test.sh
    python3 infrastructure/cost/cost.py > /dev/null
    cd infrastructure/terraform && terraform fmt -check -recursive && terraform init -backend=false -input=false && terraform validate && terraform test

# Print what the three sizes on AWS and one small server cost per month
cost:
    python3 infrastructure/cost/cost.py

# The gate: lint, types and tests of every part
test: test-api test-web

# Lint and test the server, and lint the scripts around it
test-api *args:
    cd {{api}} && uv run ruff check . {{scripts}} && uv run ruff format --check . {{scripts}} && uv run pytest -n auto {{args}}

# Lint, type-check, test and build the web app
test-web: _openapi
    @cd {{web}} && npm run --silent api-types -- --check || { echo "The API has changed. Run just api-types, and commit what it writes"; exit 1; }
    cd {{web}} && npm run check

# Use the built product in a browser as people do. Needs `npx playwright install chromium` once
test-e2e *args: build-web
    cd {{api}} && uv run openannotate-server fetch-models --to openannotate_server/web/models
    cd {{web}} && npx playwright test {{args}}

# Lint and test the model server. Not part of the gate, because PyTorch is large
test-ml *args:
    cd {{ml}} && uv run --extra cpu ruff check . && uv run --extra cpu ruff format --check . && uv run --extra cpu pytest {{args}}

# Lint and test the Python SDK
test-sdk *args:
    @cd {{api}} && uv sync --quiet # the tests start this server, and wait a minute for it
    cd packages/sdk-python && uv run --all-extras ruff check . && uv run --all-extras ruff format --check . && uv run --all-extras pytest {{args}}

# Fix formatting
format:
    cd {{api}} && uv run ruff check --fix . {{scripts}} && uv run ruff format . {{scripts}}
    cd {{web}} && npm run format

# Regenerate the TypeScript types of the API
api-types: _openapi
    cd {{web}} && npm run api-types

[private]
_openapi:
    cd {{api}} && uv run openannotate-server openapi > ../web/openapi.json

# Write the migration for a change in models.py, after the last one: just migration "What changes"
migration what:
    cd {{api}} && uv run python migration.py {{quote(what)}}
