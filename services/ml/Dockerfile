# The model server of OpenAnnotate.
#
#   docker build -t openannotate-ml services/ml                             CPU
#   docker build -t openannotate-ml:cuda --build-arg DEVICE=cuda services/ml   NVIDIA GPUs
#
# Models are not in the image. They are kept in the volume /models: downloaded when it starts, or
# ahead of time with `docker run --rm -v models:/models openannotate-ml download`.

FROM python:3.12-slim-bookworm

ARG DEVICE=cpu
COPY --from=ghcr.io/astral-sh/uv:0.9 /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy PYTHONUNBUFFERED=1

WORKDIR /app
COPY pyproject.toml uv.lock README.md ./
# The dependencies are a layer of their own, because they are large and rarely change.
RUN uv sync --frozen --no-cache --no-dev --no-install-project --extra ${DEVICE}
COPY openannotate_ml openannotate_ml
RUN uv sync --frozen --no-cache --no-dev --extra ${DEVICE}

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
RUN useradd --uid 10001 --create-home app && mkdir /models && chown app /models
USER app
VOLUME /models
ENV PATH=/app/.venv/bin:$PATH OA_ML_MODELS_DIR=/models
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s \
    CMD ["python", "-c", "import urllib.request as u; u.urlopen('http://127.0.0.1:8090/healthz', timeout=4)"]
ENTRYPOINT ["openannotate-ml"]
CMD ["serve", "--host", "0.0.0.0"]
