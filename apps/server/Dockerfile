# Imagen de KameHouse para despliegue en la nube (KAMEHOUSE_MODE=cloud).
#
# Contexto de construcción: la raíz del repositorio. Desde la raíz:
#   docker build -f apps/server/Dockerfile -t kamehouse:cloud .
# En la VM ARM64 de Oracle se construye de forma nativa; no hace falta compilación cruzada.

# Etapa 1: compilar la web (genera apps/web/out).
FROM node:22-bookworm-slim AS web
WORKDIR /src
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile \
 && pnpm --filter kamehouse-web build

# Etapa 2: compilar el servidor con la web embebida (//go:embed all:web).
FROM golang:1.26-bookworm AS server
WORKDIR /src/apps/server
ENV CGO_ENABLED=0
COPY apps/server/ ./
COPY --from=web /src/apps/web/out ./web
RUN go mod download \
 && go build -trimpath -ldflags="-s -w" -o /out/kamehouse .

# Etapa 3: imagen final con ffmpeg y fpcalc del sistema y un usuario sin privilegios.
FROM ubuntu:24.04
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg libchromaprint-tools ca-certificates curl tzdata \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --home-dir /data --shell /usr/sbin/nologin kamehouse \
 && mkdir -p /data \
 && chown kamehouse:kamehouse /data
COPY --from=server /out/kamehouse /usr/local/bin/kamehouse

# El modo nube va fijado en la imagen: sin él, el servidor arranca como en un PC con
# exenciones de loopback y sin contraseña obligatoria.
ENV KAMEHOUSE_MODE=cloud \
    KAMEHOUSE_DATA_DIR=/data \
    KAMEHOUSE_HOST=0.0.0.0 \
    KAMEHOUSE_PORT=43211

USER kamehouse
WORKDIR /data
VOLUME ["/data"]
EXPOSE 43211

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD curl -fsS http://127.0.0.1:43211/api/health || exit 1

ENTRYPOINT ["/usr/local/bin/kamehouse"]
