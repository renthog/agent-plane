FROM ghcr.io/astral-sh/uv:latest AS uv_bin
FROM oven/bun:1 AS bun_bin

FROM node:24-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

# Install core dev utilities, Postgres client (psql/pg_dump), Python, ripgrep, jq, git, and GitHub CLI (gh)
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    build-essential \
    ca-certificates \
    curl \
    git \
    gnupg \
    jq \
    openssh-client \
    postgresql-client \
    procps \
    python3 \
    ripgrep \
  && mkdir -p -m 755 /etc/apt/keyrings \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends gh \
  && rm -rf /var/lib/apt/lists/*

# Copy uv, uvx, and bun into /usr/local/bin so /home/dev volume mounts never shadow them
COPY --from=uv_bin /uv /uvx /usr/local/bin/
COPY --from=bun_bin /usr/local/bin/bun /usr/local/bin/bun
RUN ln -sf /usr/local/bin/bun /usr/local/bin/bunx

# Enable pnpm globally in /usr/local/bin and install the worker harness CLIs (Claude Code, OpenCode) globally
RUN corepack enable && corepack prepare pnpm@10.28.1 --activate \
  && npm install -g @anthropic-ai/claude-code@latest opencode-ai@latest \
  && npm cache clean --force

ARG DEV_UID=501
ARG DEV_GID=20

# Compile zero-arg setuid-root helper that reclaims uid=0 files written from macOS via OrbStack FUSE
COPY scripts/fix-workspaces-owner.c /tmp/fix-workspaces-owner.c
RUN gcc -O2 -Wall -Wextra \
    -DTARGET_UID=${DEV_UID} -DTARGET_GID=${DEV_GID} \
    /tmp/fix-workspaces-owner.c -o /usr/local/bin/fix-workspaces-owner \
  && rm /tmp/fix-workspaces-owner.c \
  && chown root:root /usr/local/bin/fix-workspaces-owner \
  && chmod 4755 /usr/local/bin/fix-workspaces-owner

# Match host user UID/GID so container and docker exec default to unprivileged dev user
RUN userdel -r node 2>/dev/null || true \
  && (getent group "${DEV_GID}" >/dev/null || groupadd -g "${DEV_GID}" devgroup) \
  && useradd -u "${DEV_UID}" -g "${DEV_GID}" -m -d /home/dev -s /bin/bash dev \
  && mkdir -p /workspaces /data /home/dev /app \
  && chown -R "${DEV_UID}:${DEV_GID}" /workspaces /data /home/dev /app

ENV PATH="/home/dev/.local/share/pnpm:/home/dev/.local/bin:/usr/local/bin:/usr/bin:/bin"

WORKDIR /app
COPY --chown=${DEV_UID}:${DEV_GID} package.json pnpm-lock.yaml tsconfig.json drizzle.config.ts ./

USER ${DEV_UID}:${DEV_GID}
RUN pnpm install --frozen-lockfile

COPY --chown=${DEV_UID}:${DEV_GID} drizzle ./drizzle
COPY --chown=${DEV_UID}:${DEV_GID} src ./src
COPY --chown=${DEV_UID}:${DEV_GID} test ./test
RUN pnpm run typecheck

EXPOSE 3100
CMD ["node", "src/main.ts"]
