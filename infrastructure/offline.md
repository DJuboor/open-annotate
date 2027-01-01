# Installing without internet

The app loads nothing from the internet: not in the browser, and not on the server. Only the
images have to be carried over. The commands use version 1.1.0 and machines with amd64
processors; write arm64 for others.

## On a machine with internet

```bash
version=1.1.0
platform=linux/amd64
app=ghcr.io/djuboor/open-annotate:$version
postgres=pgvector/pgvector:0.8.7-pg17-trixie

docker pull --platform $platform $app
docker pull --platform $platform $postgres
docker save $app $postgres | gzip > openannotate-images.tar.gz

base=https://raw.githubusercontent.com/DJuboor/open-annotate/v$version
curl --fail --remote-name $base/compose.yaml --remote-name $base/compose.gpu.yaml
```

Copy `openannotate-images.tar.gz` and both compose files to the other machine.

## On the machine without internet

```bash
docker load --input openannotate-images.tar.gz
```

`docker load` restores names but not digests, so name both images in a file `.env` next to
`compose.yaml`:

```bash
cat > .env <<'END'
OA_IMAGE=ghcr.io/djuboor/open-annotate:1.1.0
OA_POSTGRES_IMAGE=pgvector/pgvector:0.8.7-pg17-trixie
END
docker compose up --detach --wait --pull never
```

Let's Encrypt needs the internet, so the `https` profile does not work here. Put the proxy you
already have in front of port 8080, with a certificate of your own authority, and set
`OA_PUBLIC_URL` to its address.

## The model server

Models are not in its image, so download them once and carry the volume over as well.

```bash
# With internet. Without an NVIDIA GPU, leave out -cuda.
models=ghcr.io/djuboor/open-annotate-models:1.1.0-cuda
docker pull --platform linux/amd64 $models
docker run --rm --volume oa-models:/models $models download
docker run --rm --volume oa-models:/models --entrypoint tar $models --create --directory /models . | gzip > openannotate-models.tar.gz
docker save $models | gzip > openannotate-models-image.tar.gz

# Without internet
docker load --input openannotate-models-image.tar.gz
```

There, add these lines to `.env`, put the models into the volume, and start again. Without a GPU,
leave out `COMPOSE_FILE`.

```bash
cat >> .env <<'END'
OA_MODELS_IMAGE=ghcr.io/djuboor/open-annotate-models:1.1.0-cuda
COMPOSE_FILE=compose.yaml:compose.gpu.yaml
COMPOSE_PROFILES=models
OA_MODEL_SERVER=http://models:8090
OA_ML_OFFLINE=true
END
gunzip --stdout openannotate-models.tar.gz |
  docker compose run --rm -T --entrypoint tar models --extract --directory /models
docker compose up --detach --wait --pull never
```

The app connects the model server by itself.

## Kubernetes

Load the images into the registry that the cluster uses, with the chart from
`helm pull oci://ghcr.io/djuboor/charts/openannotate --version 1.1.0`:

```bash
registry=registry.example.internal
for image in ghcr.io/djuboor/open-annotate:1.1.0 pgvector/pgvector:0.8.7-pg17-trixie; do
  docker tag $image $registry/${image#ghcr.io/}
  docker push $registry/${image#ghcr.io/}
done

helm install openannotate openannotate-1.0.0.tgz \
  --set image.repository=$registry/djuboor/open-annotate \
  --set postgres.image=$registry/pgvector/pgvector:0.8.7-pg17-trixie
```
