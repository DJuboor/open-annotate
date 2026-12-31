# OpenAnnotate in a Space of Hugging Face. README.md next to this file has the settings.
FROM ghcr.io/djuboor/open-annotate:latest
# A Space runs as user 1000. Postgres refuses a user without a name, and needs a home to write to.
USER root
RUN useradd --uid 1000 --create-home user
USER user
ENV HOME=/home/user
