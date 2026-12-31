# syntax=docker/dockerfile:1
# One image for the app and its workers: the API, the web app, ffmpeg, and a small Postgres that
# is only used when DATABASE_URL is not set. Nothing in it needs the internet once it is built.

# Built once on the machine's own architecture: the result is the same for all of them.
FROM --platform=$BUILDPLATFORM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS web
WORKDIR /web
COPY services/web/package.json services/web/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY services/web ./
RUN npm run build

FROM ghcr.io/astral-sh/uv:0.14.0 AS uv

FROM python:3.12-slim-trixie@sha256:df5f432ededef71dda688441d1e57f631b2427541ac6cce5cf65da41745d3f76 AS server
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never UV_PROJECT_ENVIRONMENT=/opt/openannotate
WORKDIR /src
COPY services/api/pyproject.toml services/api/uv.lock services/api/README.md ./
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --no-install-project
COPY services/api/openannotate_server openannotate_server
COPY --from=web /web/dist openannotate_server/web
# The models for selecting an object with a click, finding similar ones, and finding by meaning.
RUN --mount=type=cache,target=/models \
    /opt/openannotate/bin/python -m openannotate_server.cli fetch-models --to /models \
    && cp -R /models openannotate_server/web/models
# uv only looks at pyproject.toml to see whether a package changed, and would take an older build.
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --no-editable --refresh-package openannotate-server

FROM python:3.12-slim-trixie@sha256:df5f432ededef71dda688441d1e57f631b2427541ac6cce5cf65da41745d3f76
# ffmpeg installs graphics drivers for showing video in a window (LLVM, Mesa, Z3). They are 190 MB
# and the ffmpeg programs do not link to them; running both programs here proves that.
# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/* /usr/lib/*/libLLVM* /usr/lib/*/libgallium* /usr/lib/*/libz3* \
    && ffmpeg -version > /dev/null && ffprobe -version > /dev/null \
    && useradd --uid 10001 --user-group --no-create-home openannotate \
    && install -d -o openannotate -g openannotate /data
COPY --from=server /opt/openannotate /opt/openannotate
ENV PATH=/opt/openannotate/bin:$PATH PYTHONUNBUFFERED=1 OA_DATA_DIR=/data
USER 10001:10001
# The root file system can be read-only. Only /data and /tmp are written to.
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=5s --start-period=90s --start-interval=2s \
    CMD ["python", "-c", "import urllib.request as r; r.urlopen('http://127.0.0.1:8080/readyz', timeout=4)"]
ENTRYPOINT ["openannotate-server"]
CMD ["up", "--host", "0.0.0.0"]
