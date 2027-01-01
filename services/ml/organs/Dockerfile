# The server that outlines organs in CT and MR. It reads scans with the SDK of this repository, so
# it is built from the root:
#
#   docker build -t openannotate-organs --file services/ml/organs/Dockerfile .
#   docker build -t openannotate-organs:cuda --build-arg DEVICE=cuda --file services/ml/organs/Dockerfile .
#
# The models are not in the image. They are downloaded into the volume /models when a scan needs them.

FROM python:3.12-slim-bookworm

ARG DEVICE=cpu
COPY --from=ghcr.io/astral-sh/uv:0.9 /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy PYTHONUNBUFFERED=1

WORKDIR /app
COPY services/api/pyproject.toml services/api/
COPY packages/sdk-python packages/sdk-python
COPY services/ml/organs/pyproject.toml services/ml/organs/uv.lock services/ml/organs/
RUN uv sync --project services/ml/organs --frozen --no-cache --no-dev --extra ${DEVICE}
COPY services/ml/openannotate_ml services/ml/openannotate_ml
COPY services/ml/organs/*.py services/ml/organs/

RUN useradd --uid 10001 --create-home app && mkdir /models && chown app /models
USER app
VOLUME /models
WORKDIR /app/services/ml
ENV PATH=/app/services/ml/organs/.venv/bin:$PATH OA_ML_MODELS_DIR=/models
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s \
    CMD ["python", "-c", "import urllib.request as u; u.urlopen('http://127.0.0.1:8090/healthz', timeout=4)"]
CMD ["uvicorn", "organs.server:app", "--host", "0.0.0.0", "--port", "8090"]
