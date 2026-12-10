# ============================================================
# Cerebro Digital V7.3.16 — Dockerfile de producción
# ============================================================
# Multi-stage build:
#   · Stage 1 (builder): compila sqlite3, bcrypt y demás nativos.
#   · Stage 2 (runtime): imagen mínima solo con lo necesario.
# ============================================================

# ------------------------------------------------------------
# STAGE 1: BUILDER
# ------------------------------------------------------------
FROM node:20-bookworm-slim AS builder

# Dependencias para compilar módulos nativos (sqlite3, bcrypt, node-gyp)
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 \
      make \
      g++ \
      ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copiar manifests primero (mejor cache de capas)
COPY package*.json ./

# Instalar TODAS las dependencias (incluye dev) para compilar nativos
RUN npm ci --include=dev --no-audit --no-fund

# Copiar el resto del código
COPY . .

# ------------------------------------------------------------
# STAGE 2: RUNTIME
# ------------------------------------------------------------
FROM node:20-bookworm-slim AS runtime

# Utilidades mínimas de runtime:
#   · tini    → init correcto, reapea zombies, propaga señales
#   · wget    → healthcheck
#   · sqlite3 → CLI para diagnóstico manual (opcional)
#   · ca-certificates → TLS hacia APIs externas (Ollama cloud, etc.)
RUN apt-get update && apt-get install -y --no-install-recommends \
      tini \
      wget \
      ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && apt-get clean

# Usuario no-root
RUN groupadd --system --gid 1001 cerebro \
 && useradd  --system --uid 1001 --gid cerebro --create-home cerebro

WORKDIR /app

# Copiar node_modules del builder (ya compilados) y el código
COPY --from=builder --chown=cerebro:cerebro /app/node_modules ./node_modules
COPY --from=builder --chown=cerebro:cerebro /app ./

# Carpetas persistentes (se sobreescriben con volúmenes en runtime)
RUN mkdir -p /app/database /app/backups /app/exports /app/logs \
 && chown -R cerebro:cerebro /app

USER cerebro

# Puerto de la app
EXPOSE 3000

# Variables por defecto (se sobreescriben desde docker-compose / .env)
ENV NODE_ENV=production \
    PORT=3000 \
    DATABASE_PATH=/app/database/cerebro.db \
    BOOT_TRACKER_FILE=/app/.cerebro-boot-tracker.json

# Healthcheck (usa el endpoint ligero /api/ping)
# [HEALTHFIX] Healthcheck dinámico: usa $PORT para soportar tenants multi-puerto
HEALTHCHECK --interval=30s --timeout=15s --start-period=300s --retries=12 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/api/ping" || exit 1

# tini como PID 1 → señales limpias, sin zombies
ENTRYPOINT ["/usr/bin/tini", "--"]

# Arranque de la app con flags de memoria controlada
CMD ["node", "--expose-gc", "--max-old-space-size=6144", "server.js"]
