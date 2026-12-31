# syntax=docker/dockerfile:1
# The public demo: the image of the product with the invented work in it. A container needs only
# seconds until visitors can come, and starts as new every time, so nothing has to be kept.
ARG IMAGE=ghcr.io/djuboor/open-annotate:1.1.0

# On the machine's own architecture, because this takes minutes and many more in emulation. The
# result is text and files, which are the same for all of them. The database is not, and the key is
# for each container to make, because whoever has the image could read this one.
FROM --platform=$BUILDPLATFORM ${IMAGE} AS invented
USER root
RUN install -d -o openannotate -g openannotate /demo
USER 10001:10001
RUN OA_DATA_DIR=/demo OA_DEMO_VISITORS=1 openannotate-server demo \
    && rm -r /demo/postgres /demo/secret_key

# What Cloudflare serves without the container: docker build --target pages --output pages .
FROM --platform=$BUILDPLATFORM ${IMAGE} AS written
COPY pages.py /tmp/
RUN python /tmp/pages.py /tmp/pages
FROM scratch AS pages
COPY --from=written /tmp/pages /

FROM ${IMAGE}
# Not /data, which is a volume: what a build writes there is lost.
ENV OA_DATA_DIR=/demo OA_DEMO_VISITORS=40
COPY --from=invented --chown=10001:10001 /demo /demo
RUN openannotate-server demo && rm -f /demo/secret_key
